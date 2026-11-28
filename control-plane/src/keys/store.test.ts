import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { KEY_LIMITS } from '@openupstream/sdk';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { listJobRows } from '../jobs/store.js';
import { listServiceRows } from '../services/store.js';
import { createKey, deleteKeyGrant, getKey, keyForCall, listKeys, openKeyMaterial, purgeDeletedKeys, putKeyGrant, restoreKey, rotateKey, scheduleKeyDeletion } from './store.js';

let db: TestDatabase;
const kek: KeyEncryptionKey = { id: 'kek-1', key: randomBytes(32) };

before(async () => {
    db = await createTestDatabase();
});

after(async () => {
    await db.close();
});

async function createProject(): Promise<string> {
    const account = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('Acme') returning id`);
    const project = await db.pool.query<{ id: string }>(`insert into projects (account_id, name) values ($1, $2) returning id`, [
        account.rows[0]?.id,
        `p-${randomBytes(4).toString('hex')}`,
    ]);
    const id = project.rows[0]?.id;
    assert.ok(id);
    return id;
}

const created = async (projectId: string, name: string) => {
    const key = await createKey(db.pool, kek, projectId, name);
    assert.ok(key.ok);
    return key.value;
};

const ageDeletion = (id: string, interval: string) => db.pool.query(`update keys set deleted_at = now() - $2::interval where id = $1`, [id, interval]);

test('a new Key has version 1, 32 bytes of material stored sealed, and is listed by name', async () => {
    const projectId = await createProject();
    const key = await created(projectId, 'site-passwords');
    assert.deepEqual({ name: key.name, version: key.version, state: key.state, deletesAt: key.deletesAt }, { name: 'site-passwords', version: 1, state: 'active', deletesAt: null });
    assert.equal(key.rotatedAt, key.createdAt);
    await created(projectId, 'invoices');
    assert.deepEqual((await listKeys(db.pool, projectId)).map((listed) => listed.name), ['invoices', 'site-passwords']);

    const material = await openKeyMaterial(db.pool, kek, projectId, key.id, 1);
    assert.ok(material.ok);
    assert.equal(material.value.length, 32);
    const stored = await db.pool.query<{ material: Buffer }>('select material from key_versions where key_id = $1', [key.id]);
    assert.equal(stored.rows[0]?.material.includes(material.value), false, 'the row holds no plain material');
    assert.equal(stored.rows[0]?.material.includes(Buffer.from(material.value.toString('base64'))), false);
});

test('a name is unique in its Project, and a Project that is gone or unknown gets no Key', async () => {
    const projectId = await createProject();
    await created(projectId, 'main');
    const again = await createKey(db.pool, kek, projectId, 'main');
    assert.deepEqual(again, { ok: false, error: { kind: 'name-taken', name: 'main' } });
    // The same name in another Project is another Key.
    await created(await createProject(), 'main');

    await db.pool.query('update projects set deleted_at = now() where id = $1', [projectId]);
    assert.deepEqual(await createKey(db.pool, kek, projectId, 'other'), { ok: false, error: { kind: 'not-found' } });
    assert.deepEqual(await createKey(db.pool, kek, '00000000-0000-4000-8000-00000000ffff', 'x'), { ok: false, error: { kind: 'not-found' } });
});

test('a Project has a limited number of Keys, those pending deletion included', async () => {
    const projectId = await createProject();
    const keys = [];
    for (let n = 0; n < KEY_LIMITS.maxPerProject; n++) {
        keys.push(await created(projectId, `key-${n}`));
    }
    const refused = { ok: false, error: { kind: 'too-many', limit: KEY_LIMITS.maxPerProject } };
    assert.deepEqual(await createKey(db.pool, kek, projectId, 'one-more'), refused);
    await scheduleKeyDeletion(db.pool, projectId, keys[0]?.id ?? '');
    assert.deepEqual(await createKey(db.pool, kek, projectId, 'one-more'), refused);
});

test('rotate adds a version with other material; the older version still opens', async () => {
    const projectId = await createProject();
    const key = await created(projectId, 'main');
    const first = await openKeyMaterial(db.pool, kek, projectId, key.id, 1);
    const rotated = await rotateKey(db.pool, kek, projectId, key.id);
    assert.ok(rotated.ok && first.ok);
    assert.equal(rotated.value.version, 2);
    assert.ok(rotated.value.rotatedAt >= key.rotatedAt);
    const second = await openKeyMaterial(db.pool, kek, projectId, key.id, 2);
    assert.ok(second.ok);
    assert.notDeepEqual(second.value, first.value);
    assert.deepEqual(await openKeyMaterial(db.pool, kek, projectId, key.id, 1), first);
    assert.deepEqual(await openKeyMaterial(db.pool, kek, projectId, key.id, 3), { ok: false, error: { kind: 'not-found' } });

    // Two rotations at once get two versions.
    const both = await Promise.all([rotateKey(db.pool, kek, projectId, key.id), rotateKey(db.pool, kek, projectId, key.id)]);
    assert.deepEqual(both.map((result) => (result.ok ? result.value.version : result.error.kind)).sort(), [3, 4]);
});

test('a Key has a limited number of versions', async () => {
    const projectId = await createProject();
    const key = await created(projectId, 'main');
    await db.pool.query(`insert into key_versions (key_id, version, material) values ($1, $2, '\\x00')`, [key.id, KEY_LIMITS.maxVersions]);
    assert.deepEqual(await rotateKey(db.pool, kek, projectId, key.id), { ok: false, error: { kind: 'too-many-versions', limit: KEY_LIMITS.maxVersions } });
    assert.equal((await getKey(db.pool, projectId, key.id))?.version, KEY_LIMITS.maxVersions);
});

test('an Account with a Hold gets no Key, whoever inserts it', async () => {
    const projectId = await createProject();
    await db.pool.query(`insert into account_holds (account_id, reason) select account_id, 'unpaid' from projects where id = $1`, [projectId]);
    assert.deepEqual(await createKey(db.pool, kek, projectId, 'main'), { ok: false, error: { kind: 'held' } });
    assert.deepEqual(await listKeys(db.pool, projectId), []);
});

test("a version's material opens only for its own Key, version and Project", async () => {
    const projectId = await createProject();
    const key = await created(projectId, 'main');
    const other = await created(projectId, 'other');
    await db.pool.query('update key_versions set material = (select material from key_versions where key_id = $1) where key_id = $2', [key.id, other.id]);
    const swapped = await openKeyMaterial(db.pool, kek, projectId, other.id, 1);
    assert.ok(!swapped.ok);
    assert.equal(swapped.error.kind, 'sealing');
    assert.deepEqual(await openKeyMaterial(db.pool, kek, await createProject(), key.id, 1), { ok: false, error: { kind: 'not-found' } });
});

test('a deleted Key is pending deletion for 7 days: no rotation, no material, and it can be restored', async () => {
    const projectId = await createProject();
    const key = await created(projectId, 'main');
    const deleted = await scheduleKeyDeletion(db.pool, projectId, key.id);
    assert.equal(deleted?.state, 'pending-deletion');
    assert.ok(deleted?.deletesAt);
    const days = (Date.parse(deleted.deletesAt) - Date.now()) / 86_400_000;
    // The Database's clock, not this machine's, so not to the second.
    assert.ok(Math.abs(days - KEY_LIMITS.deletionDays) < 0.01, `${days} days`);
    // Deleting again keeps the date.
    assert.equal((await scheduleKeyDeletion(db.pool, projectId, key.id))?.deletesAt, deleted.deletesAt);

    assert.deepEqual(await rotateKey(db.pool, kek, projectId, key.id), { ok: false, error: { kind: 'pending-deletion' } });
    assert.deepEqual(await openKeyMaterial(db.pool, kek, projectId, key.id, 1), { ok: false, error: { kind: 'pending-deletion' } });
    assert.deepEqual(await createKey(db.pool, kek, projectId, 'main'), { ok: false, error: { kind: 'name-taken', name: 'main' } });

    // Once the wait is over the Key counts as erased, also before the cleanup has run.
    await ageDeletion(key.id, '7 days 1 minute');
    assert.deepEqual(await restoreKey(db.pool, projectId, key.id), { ok: false, error: { kind: 'not-found' } });
    assert.equal((await getKey(db.pool, projectId, key.id))?.state, 'pending-deletion');

    await ageDeletion(key.id, '6 days 23 hours');
    assert.equal(await purgeDeletedKeys(db.pool), 0);
    const restored = await restoreKey(db.pool, projectId, key.id);
    assert.ok(restored.ok);
    assert.deepEqual({ state: restored.value.state, deletesAt: restored.value.deletesAt }, { state: 'active', deletesAt: null });
    assert.ok((await openKeyMaterial(db.pool, kek, projectId, key.id, 1)).ok);
    assert.deepEqual(await restoreKey(db.pool, projectId, key.id), { ok: false, error: { kind: 'not-pending-deletion' } });
});

test('after 7 days the cleanup erases the Key and its versions, and its name is free again', async () => {
    const projectId = await createProject();
    const key = await created(projectId, 'main');
    const kept = await created(projectId, 'kept');
    await scheduleKeyDeletion(db.pool, projectId, key.id);
    await ageDeletion(key.id, '7 days 1 minute');
    assert.equal(await purgeDeletedKeys(db.pool), 1);
    assert.equal(await getKey(db.pool, projectId, key.id), undefined);
    assert.equal((await db.pool.query('select 1 from key_versions where key_id = $1', [key.id])).rowCount, 0);
    assert.deepEqual(await restoreKey(db.pool, projectId, key.id), { ok: false, error: { kind: 'not-found' } });
    assert.ok(await getKey(db.pool, projectId, kept.id));
    await created(projectId, 'main');
});

test('a Key of another Project is not found', async () => {
    const key = await created(await createProject(), 'main');
    const elsewhere = await createProject();
    assert.equal(await getKey(db.pool, elsewhere, key.id), undefined);
    assert.equal(await scheduleKeyDeletion(db.pool, elsewhere, key.id), undefined);
    assert.deepEqual(await rotateKey(db.pool, kek, elsewhere, key.id), { ok: false, error: { kind: 'not-found' } });
    assert.deepEqual(await restoreKey(db.pool, elsewhere, key.id), { ok: false, error: { kind: 'not-found' } });
});

test("deleting the Project's row takes its Keys with it", async () => {
    const projectId = await createProject();
    const key = await created(projectId, 'main');
    await db.pool.query('delete from projects where id = $1', [projectId]);
    assert.equal((await db.pool.query('select 1 from keys where id = $1', [key.id])).rowCount, 0);
});

const digest = `sha256:${'c'.repeat(64)}`;
const createService = async (projectId: string, name: string): Promise<string> =>
    (
        await db.pool.query<{ id: string }>(
            `insert into services (project_id, name, image, image_digest, memory_mb, cpu_millicores, port) values ($1, $2, 'ghcr.io/acme/x:v1', $3, 256, 250, 8080) returning id`,
            [projectId, name, digest],
        )
    ).rows[0]?.id ?? '';
const createJob = async (projectId: string, name: string): Promise<string> =>
    (
        await db.pool.query<{ id: string }>(
            `insert into jobs (project_id, name, image, image_digest, memory_mb, cpu_millicores, timeout_seconds) values ($1, $2, 'ghcr.io/acme/x:v1', $3, 256, 250, 60) returning id`,
            [projectId, name, digest],
        )
    ).rows[0]?.id ?? '';

test('a Service and a Job of the Project get grants, listed on the Key by name; a grant is changed by granting again', async () => {
    const projectId = await createProject();
    const key = await created(projectId, 'main');
    assert.deepEqual(key.grants, []);
    const api = await createService(projectId, 'api');
    const worker = await createJob(projectId, 'apply');
    assert.ok((await putKeyGrant(db.pool, projectId, key.id, api, 'encrypt')).ok);
    const granted = await putKeyGrant(db.pool, projectId, key.id, worker, 'decrypt');
    assert.ok(granted.ok);
    assert.deepEqual(
        granted.value.grants.map(({ holder, id, name, access }) => ({ holder, id, name, access })),
        [
            { holder: 'service', id: api, name: 'api', access: 'encrypt' },
            { holder: 'job', id: worker, name: 'apply', access: 'decrypt' },
        ],
    );
    assert.match(granted.value.grants[0]?.createdAt ?? '', /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);

    const changed = await putKeyGrant(db.pool, projectId, key.id, api, 'both');
    assert.ok(changed.ok);
    assert.deepEqual(changed.value.grants.map((grant) => grant.access), ['both', 'decrypt']);
    assert.deepEqual((await listKeys(db.pool, projectId))[0]?.grants.length, 2);
});

test("no grant for another Project's Service, an unknown id, or a Key pending deletion", async () => {
    const projectId = await createProject();
    const key = await created(projectId, 'main');
    const elsewhere = await createProject();
    const foreign = await createService(elsewhere, 'api');
    assert.deepEqual(await putKeyGrant(db.pool, projectId, key.id, foreign, 'both'), { ok: false, error: { kind: 'holder-not-found' } });
    assert.deepEqual(await putKeyGrant(db.pool, projectId, key.id, '00000000-0000-4000-8000-00000000ffff', 'both'), { ok: false, error: { kind: 'holder-not-found' } });
    assert.deepEqual(await putKeyGrant(db.pool, elsewhere, key.id, foreign, 'both'), { ok: false, error: { kind: 'not-found' } });
    await scheduleKeyDeletion(db.pool, projectId, key.id);
    assert.deepEqual(await putKeyGrant(db.pool, projectId, key.id, await createService(projectId, 'api'), 'both'), { ok: false, error: { kind: 'pending-deletion' } });
    assert.deepEqual((await getKey(db.pool, projectId, key.id))?.grants, []);
});

test('a grant goes when it is taken away, with its Service or Job, and with its Key', async () => {
    const projectId = await createProject();
    const key = await created(projectId, 'main');
    const api = await createService(projectId, 'api');
    const job = await createJob(projectId, 'apply');
    await putKeyGrant(db.pool, projectId, key.id, api, 'encrypt');
    await putKeyGrant(db.pool, projectId, key.id, job, 'decrypt');
    assert.equal(await deleteKeyGrant(db.pool, await createProject(), key.id, api), false, "not through another Project");
    assert.equal(await deleteKeyGrant(db.pool, projectId, key.id, api), true);
    assert.equal(await deleteKeyGrant(db.pool, projectId, key.id, api), false);
    assert.deepEqual((await getKey(db.pool, projectId, key.id))?.grants.map((grant) => grant.name), ['apply']);
    await db.pool.query('delete from jobs where id = $1', [job]);
    assert.deepEqual((await getKey(db.pool, projectId, key.id))?.grants, []);
    await putKeyGrant(db.pool, projectId, key.id, api, 'encrypt');
    await db.pool.query('delete from keys where id = $1', [key.id]);
    assert.equal((await db.pool.query('select 1 from key_grants where service_id = $1', [api])).rowCount, 0);
});

test('the key API finds a Key by name in the caller\'s Project, with the caller\'s own grant and the newest version', async () => {
    const projectId = await createProject();
    const key = await created(projectId, 'main');
    await rotateKey(db.pool, kek, projectId, key.id);
    const api = await createService(projectId, 'api');
    const worker = await createService(projectId, 'worker');
    const job = await createJob(projectId, 'apply');
    await putKeyGrant(db.pool, projectId, key.id, api, 'encrypt');
    await putKeyGrant(db.pool, projectId, key.id, job, 'decrypt');
    const call = (holder: 'service' | 'job', id: string, name = 'main', project = projectId) => keyForCall(db.pool, { projectId: project, holder, id }, name);
    assert.deepEqual(await call('service', api), { id: key.id, state: 'active', version: 2, access: 'encrypt' });
    assert.deepEqual(await call('job', job), { id: key.id, state: 'active', version: 2, access: 'decrypt' });
    assert.equal((await call('service', worker))?.access, undefined, 'a Service without a grant');
    assert.equal((await call('job', api))?.access, undefined, "a Job does not get a Service's grant by having its id");
    assert.equal(await call('service', api, 'other'), undefined);
    assert.equal(await call('service', api, 'main', await createProject()), undefined, 'not from another Project');
    await deleteKeyGrant(db.pool, projectId, key.id, api);
    assert.equal((await call('service', api))?.access, undefined, 'a withdrawn grant counts from the next call');
    await scheduleKeyDeletion(db.pool, projectId, key.id);
    assert.equal((await call('job', job))?.state, 'pending-deletion');
});

test("the operators' rows say which Services and Jobs have a grant on a Key", async () => {
    const projectId = await createProject();
    const key = await created(projectId, 'main');
    const api = await createService(projectId, 'api');
    await createService(projectId, 'web');
    const job = await createJob(projectId, 'apply');
    await createJob(projectId, 'cleanup');
    const access = async () => ({
        services: Object.fromEntries((await listServiceRows(db.pool, 'site-1', projectId)).map((row) => [row.service.name, row.keyAccess])),
        jobs: Object.fromEntries((await listJobRows(db.pool, 'site-1', projectId)).map((row) => [row.job.name, row.keyAccess])),
    });
    assert.deepEqual(await access(), { services: { api: false, web: false }, jobs: { apply: false, cleanup: false } });
    await putKeyGrant(db.pool, projectId, key.id, api, 'encrypt');
    await putKeyGrant(db.pool, projectId, key.id, job, 'decrypt');
    assert.deepEqual(await access(), { services: { api: true, web: false }, jobs: { apply: true, cleanup: false } });
    await deleteKeyGrant(db.pool, projectId, key.id, api);
    assert.equal((await access()).services['api'], false);
});
