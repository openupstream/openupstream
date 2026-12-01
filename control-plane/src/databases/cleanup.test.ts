import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { createService, deleteService } from '../services/store.js';
import { err, ok } from '../result.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { type CleanupCall, adminSecretManifest, definitionRolesPass, projectAdminCredentials } from './cleanup.js';
import { syncDefinitionRoles } from './definition-roles.js';
import { listDatabaseRows } from './rows.js';
import { createDatabase } from './store.js';

let db: TestDatabase;
const kek: KeyEncryptionKey = { id: 'kek-1', key: randomBytes(32) };

before(async () => {
    db = await createTestDatabase();
});

after(async () => {
    await db.close();
});

/** A Project with a Database `main` and a Service that names it with a role of its own. */
async function setup(serviceName = 'api') {
    const account = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('Acme') returning id`);
    const project = await db.pool.query<{ id: string }>(`insert into projects (account_id, name) values ($1, $2) returning id`, [
        account.rows[0]?.id,
        `p-${randomBytes(4).toString('hex')}`,
    ]);
    const projectId = project.rows[0]?.id as string;
    const database = await createDatabase(db.pool, projectId, { name: 'main', memoryMb: 256, storageGb: 1, homeSite: 'hetzner-fsn1' });
    assert.ok(database.ok);
    const service = await createService(db.pool, projectId, {
        id: randomUUID(),
        name: serviceName,
        image: 'ghcr.io/acme/api:v1',
        imageDigest: `sha256:${'0'.repeat(64)}`,
        replicas: 1,
        memoryMb: 256,
        cpuMillicores: 250,
        cpuBurst: 2 as const,
        rollout: 'overlap' as const,
        port: 8080,
        homeSite: null,
        registryAuth: null,
        databases: [{ id: database.value.id, access: 'own' }],
    });
    assert.ok(service.ok);
    assert.ok((await syncDefinitionRoles(db.pool, kek, projectId, { kind: 'service', id: service.value.id, name: serviceName }, [database.value.id])).ok);
    return { projectId, databaseId: database.value.id, serviceId: service.value.id };
}

const rowOf = async (databaseId: string) => (await listDatabaseRows(db.pool)).find((row) => row.database.id === databaseId);
const rolesOf = async (databaseId: string) => (await rowOf(databaseId))?.roles ?? [];
const logs: Record<string, unknown>[] = [];
const passWith = (calls: CleanupCall[], outcome: () => ReturnType<typeof ok<void>> | ReturnType<typeof err<string>> = () => ok(undefined)) =>
    definitionRolesPass({
        pool: db.pool,
        kek,
        runCleanup: async (call) => {
            calls.push(call);
            return outcome();
        },
        log: (entry) => logs.push(entry),
    });

test("oup_admin's password is generated once per Database and written as the Secret CloudNativePG reads; the operator is told only then", async () => {
    const { projectId, databaseId } = await setup();
    assert.equal((await rowOf(databaseId))?.cleanup, undefined, 'no password yet: the Cluster would name a Secret that is not there');
    const first = await projectAdminCredentials(db.pool, kek, projectId);
    assert.ok(first.ok);
    assert.equal(first.value.length, 1);
    assert.ok((first.value[0]?.password.length ?? 0) >= 32);
    const again = await projectAdminCredentials(db.pool, kek, projectId);
    assert.deepEqual(again, first, 'the same one every time');
    const secret = adminSecretManifest(projectId, first.value[0] as { serverId: string; password: string });
    assert.equal(secret.metadata.name, `db-${databaseId}-admin`);
    assert.equal(secret.type, 'kubernetes.io/basic-auth');
    assert.equal(Buffer.from(secret.data['username'] ?? '', 'base64').toString(), 'oup_admin');
    assert.equal(secret.metadata.labels?.['cnpg.io/reload'], 'true');
    assert.equal((await rowOf(databaseId))?.cleanup, true);
});

test("a deleted Service's role has its grants taken away at the Database's primary and is then dropped, with its Secret", async () => {
    const { projectId, databaseId, serviceId } = await setup();
    assert.ok((await projectAdminCredentials(db.pool, kek, projectId)).ok);
    const calls: CleanupCall[] = [];
    await passWith(calls);
    assert.deepEqual(calls, [], 'its Service exists: nothing to clean up');

    assert.equal(await deleteService(db.pool, projectId, serviceId), 'deleted');
    const role = (await rolesOf(databaseId)).flatMap((r) => ('name' in r ? [r] : []))[0];
    assert.deepEqual([role?.name, role?.login, role?.dropped], ['svc_api', false, undefined], 'without a login at once');

    // The Database cannot be reached: nothing is marked, and the next pass tries again.
    await passWith(calls, () => err('connection refused'));
    assert.equal((await rolesOf(databaseId)).some((r) => 'name' in r && r.dropped === true), false);
    await passWith(calls);
    assert.equal(calls.length, 2);
    const second = (calls as readonly CleanupCall[])[1];
    assert.equal(second?.role, 'svc_api');
    assert.equal(second?.host, `db-${databaseId}-rw.project-${projectId}.svc.cluster.local`);
    assert.ok((second?.password.length ?? 0) >= 32);
    const dropped = (await rolesOf(databaseId)).flatMap((r) => ('name' in r ? [r] : []))[0];
    assert.deepEqual([dropped?.name, dropped?.login, dropped?.dropped], ['svc_api', false, true], 'the Cluster drops it');
    assert.equal((await db.pool.query('select 1 from env_secret_removals where project_id = $1 and name = $2', [projectId, `pg-role-${role?.id}`])).rowCount, 1);
    // Once, and its row goes a day later.
    await passWith(calls);
    assert.equal(calls.length, 2);
    await db.pool.query(`update definition_roles set dropped_at = now() - interval '2 days' where id = $1`, [role?.id]);
    await passWith(calls);
    assert.deepEqual((await rolesOf(databaseId)).flatMap((r) => ('name' in r ? [r] : [])), []);
});

test('a role a new Service of that name took over is its own again, and one in a Database from before stays as it is', async () => {
    const { projectId, databaseId, serviceId } = await setup('web');
    assert.ok((await projectAdminCredentials(db.pool, kek, projectId)).ok);
    assert.equal(await deleteService(db.pool, projectId, serviceId), 'deleted');
    const calls: CleanupCall[] = [];
    await passWith(calls);
    assert.equal(calls.length, 1);
    // Created again under the same name: the role is there again, with a login and no longer dropped.
    const again = randomUUID();
    await db.pool.query(
        `insert into services (id, project_id, name, image, image_digest, memory_mb, cpu_millicores, port) values ($1, $2, 'web', 'i', $3, 128, 100, 80)`,
        [again, projectId, `sha256:${'0'.repeat(64)}`],
    );
    assert.ok((await syncDefinitionRoles(db.pool, kek, projectId, { kind: 'service', id: again, name: 'web' }, [databaseId])).ok);
    const role = (await rolesOf(databaseId)).flatMap((r) => ('name' in r ? [r] : []))[0];
    assert.deepEqual([role?.name, role?.login, role?.dropped], ['svc_web', true, undefined]);
    assert.equal((await db.pool.query('select 1 from env_secret_removals where project_id = $1 and name = $2', [projectId, `pg-role-${role?.id}`])).rowCount, 0, 'its Secret stays');
    await passWith(calls);
    assert.equal(calls.length, 1, 'not cleaned up under a living Service');

    // A Database without the cleanup function: the role stays, without a login.
    const old = await setup('old');
    await db.pool.query('update databases set cleanup = false where id = $1', [old.databaseId]);
    assert.equal(await deleteService(db.pool, old.projectId, old.serviceId), 'deleted');
    await passWith(calls);
    assert.equal(calls.length, 1);
    const left = (await rolesOf(old.databaseId)).flatMap((r) => ('name' in r ? [r] : []))[0];
    assert.deepEqual([left?.name, left?.login, left?.dropped], ['svc_old', false, undefined]);
});

const addService = async (projectId: string, databaseId: string, name: string) => {
    const id = randomUUID();
    await db.pool.query(`insert into services (id, project_id, name, image, image_digest, memory_mb, cpu_millicores, port) values ($1, $2, $3, 'i', $4, 128, 100, 80)`, [
        id,
        projectId,
        name,
        `sha256:${'0'.repeat(64)}`,
    ]);
    return { id, synced: () => syncDefinitionRoles(db.pool, kek, projectId, { kind: 'service', id, name }, [databaseId]) };
};

test('a Service created again while its old role is cleaned up waits, and takes the role over without having its own grants taken away', async () => {
    const { projectId, databaseId, serviceId } = await setup('late');
    assert.ok((await projectAdminCredentials(db.pool, kek, projectId)).ok);
    assert.equal(await deleteService(db.pool, projectId, serviceId), 'deleted');
    const again = await addService(projectId, databaseId, 'late');
    const order: string[] = [];
    const pending: Promise<unknown>[] = [];
    await definitionRolesPass({
        pool: db.pool,
        kek,
        runCleanup: async () => {
            // The new Service's deploy arrives while the function runs: it is not let through before the role is marked.
            pending.push(again.synced().then(() => order.push('taken over')));
            await new Promise((resolve) => setTimeout(resolve, 300));
            order.push('cleaned');
            return ok(undefined);
        },
        log: (entry) => logs.push(entry),
    });
    await Promise.all(pending);
    assert.deepEqual(order, ['cleaned', 'taken over']);
    const role = (await rolesOf(databaseId)).flatMap((r) => ('name' in r ? [r] : []))[0];
    assert.deepEqual([role?.name, role?.login, role?.dropped], ['svc_late', true, undefined]);
    // And one taken over before the pass reached it is not cleaned up at all.
    const calls: CleanupCall[] = [];
    await passWith(calls);
    assert.deepEqual(calls, []);
});

test('after a failed call the other roles of that Database wait for the next pass', async () => {
    const { projectId, databaseId, serviceId } = await setup('one');
    assert.ok((await projectAdminCredentials(db.pool, kek, projectId)).ok);
    const two = await addService(projectId, databaseId, 'two');
    assert.ok((await two.synced()).ok);
    assert.equal(await deleteService(db.pool, projectId, serviceId), 'deleted');
    assert.equal(await deleteService(db.pool, projectId, two.id), 'deleted');
    const calls: CleanupCall[] = [];
    await passWith(calls, () => err('timeout'));
    assert.deepEqual(calls.map((call) => call.role), ['svc_one']);
    await passWith(calls);
    assert.deepEqual(calls.map((call) => call.role), ['svc_one', 'svc_one', 'svc_two']);
});
