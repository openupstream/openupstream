import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { KEY_LIMITS } from '@openupstream/sdk';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { createKey, getKey, listKeys, openKeyMaterial, purgeDeletedKeys, restoreKey, rotateKey, scheduleKeyDeletion } from './store.js';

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
