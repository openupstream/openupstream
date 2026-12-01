// Several Databases on one Postgres server (ARCHITECTURE.md, decision 189,
// ADR-0015 step 2): adding one, what the operator gets, the shared role of
// a Service, the setup call and a delete that leaves the server running.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { type Result, err, ok } from '../result.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { insertDatabase } from '../testing/databases.js';
import { projectAdminCredentials } from './cleanup.js';
import { projectDefinitionRoles, syncDefinitionRoles } from './definition-roles.js';
import { listDatabaseRows } from './rows.js';
import { type SetupCall, setupPass } from './setup.js';
import { addDatabase, createDatabase, deleteDatabase } from './store.js';
import { databasesAt, restoreServer } from './servers.js';
import { type LeftoversCall, retiredNamesPass } from './retired.js';

const kek: KeyEncryptionKey = { id: 'kek-1', key: randomBytes(32) };
let db: TestDatabase;

before(async () => {
    db = await createTestDatabase();
});

after(async () => db.close());

const newProject = async (): Promise<string> => {
    const account = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('acme-' || md5(random()::text)) returning id`);
    const project = await db.pool.query<{ id: string }>(`insert into projects (account_id, name) values ($1, 'shop') returning id`, [account.rows[0]?.id]);
    const projectId = project.rows[0]?.id ?? '';
    return projectId;
};

/** A new server with its first Database, as the API creates them. */
const newServer = async (projectId: string, name = 'main') => {
    const created = await createDatabase(db.pool, projectId, { name, homeSite: 'hetzner-fsn1', memoryMb: 256, storageGb: 1 });
    assert.ok(created.ok);
    return created.value;
};

test('a Database is added to a server of the per-Database layout, named after it, waiting for its setup', async () => {
    const projectId = await newProject();
    const main = await newServer(projectId);
    const added = await addDatabase(db.pool, projectId, 'main', 'auth-db');
    assert.ok(added.ok);
    assert.deepEqual([added.value.serverId, added.value.postgresName, added.value.memoryMb], [main.serverId, 'auth_db', 256]);

    const rows = (await listDatabaseRows(db.pool)).filter((row) => row.project.id === projectId);
    assert.deepEqual(
        rows.map((row) => [row.database.name, row.server?.id, row.server?.layout, row.server?.initdbName, row.setUp]),
        [
            ['main', main.serverId, 'databases', 'main', true],
            ['auth-db', main.serverId, 'databases', 'main', undefined],
        ],
    );
});

test('refused on an unknown server, on a server from before, and for a Postgres name the server has or had', async () => {
    const projectId = await newProject();
    await newServer(projectId);
    assert.deepEqual(await addDatabase(db.pool, projectId, 'nope', 'auth'), { ok: false, error: { kind: 'no-server' } });

    await insertDatabase(db.pool, { projectId, name: 'old' });
    assert.deepEqual(await addDatabase(db.pool, projectId, 'old', 'auth'), { ok: false, error: { kind: 'layout-app', server: 'old' } });

    const auth = await addDatabase(db.pool, projectId, 'main', 'auth');
    assert.ok(auth.ok);
    assert.deepEqual(await addDatabase(db.pool, projectId, 'main', 'auth'), { ok: false, error: { kind: 'postgres-name-taken', postgresName: 'auth', server: 'main' } });

    // Deleted from a server that lives on: the server stays, the name is retired there.
    assert.equal(await deleteDatabase(db.pool, projectId, auth.value.id), true);
    const { rows } = await db.pool.query<{ deleted_at: Date | null; retired_postgres_names: string[] }>(
        'select deleted_at, retired_postgres_names from postgres_servers where id = $1',
        [auth.value.serverId],
    );
    assert.deepEqual([rows[0]?.deleted_at, rows[0]?.retired_postgres_names], [null, ['auth']]);
    assert.deepEqual(await addDatabase(db.pool, projectId, 'main', 'auth'), { ok: false, error: { kind: 'postgres-name-taken', postgresName: 'auth', server: 'main' } });
    assert.deepEqual(((await listDatabaseRows(db.pool)).find((row) => row.project.id === projectId && row.database.name === 'main'))?.server?.retiredPostgresNames, ['auth']);
});

test("a Service's role is one per server: its rows in two Databases of the server share one password", async () => {
    const projectId = await newProject();
    const main = await newServer(projectId);
    const auth = await addDatabase(db.pool, projectId, 'main', 'auth');
    assert.ok(auth.ok);
    const other = await newServer(projectId, 'other');
    const definition = { kind: 'service' as const, id: randomUUID(), name: 'api' };
    await db.pool.query(
        `insert into services (id, project_id, name, image, image_digest, replicas, memory_mb, cpu_millicores) values ($1, $2, 'api', 'ghcr.io/acme/api:v1', 'sha256:${'1'.repeat(64)}', 1, 256, 250)`,
        [definition.id, projectId],
    );
    assert.ok((await syncDefinitionRoles(db.pool, kek, projectId, definition, [main.id])).ok);
    assert.ok((await syncDefinitionRoles(db.pool, kek, projectId, definition, [main.id, auth.value.id, other.id])).ok);
    const roles = await projectDefinitionRoles(db.pool, kek, projectId);
    assert.ok(roles.ok);
    const passwordIn = async (databaseId: string) => {
        const { rows } = await db.pool.query<{ id: string }>('select id from definition_roles where database_id = $1 and service_id = $2', [databaseId, definition.id]);
        return roles.value.find((role) => role.id === rows[0]?.id)?.password;
    };
    assert.equal(await passwordIn(auth.value.id), await passwordIn(main.id), 'the same role in the same server');
    assert.notEqual(await passwordIn(other.id), await passwordIn(main.id), 'another server, another role');
});

test("the setup is called as oup_admin in the added Database on its server's primary, and recorded once it worked", async () => {
    const projectId = await newProject();
    const main = await newServer(projectId);
    assert.ok((await projectAdminCredentials(db.pool, kek, projectId)).ok);
    const auth = await addDatabase(db.pool, projectId, 'main', 'auth');
    assert.ok(auth.ok);
    const calls: SetupCall[] = [];
    const logs: Record<string, unknown>[] = [];
    const pass = (answer: () => Result<void, string>) =>
        setupPass({ pool: db.pool, kek, log: (entry) => logs.push(entry), runSetup: async (call) => (calls.push(call), answer()) });

    await pass(() => err('database "auth" does not exist'));
    const ours = calls.filter((call) => call.database === 'auth');
    assert.deepEqual(ours.map((call) => [call.host, call.database]), [[`db-${main.serverId}-rw.project-${projectId}.svc.cluster.local`, 'auth']]);
    const setupAt = async () => (await db.pool.query<{ setup_at: Date | null }>('select setup_at from databases where id = $1', [auth.value.id])).rows[0]?.setup_at;
    assert.equal(await setupAt(), null, 'tried again');

    await pass(() => ok(undefined));
    assert.notEqual(await setupAt(), null);
    const before = calls.length;
    await pass(() => ok(undefined));
    assert.equal(calls.filter((call) => call.database === 'auth').length, ours.length + 1, 'not called again');
    assert.ok(calls.length >= before);
});

test("an added Database's row tells the operator the server's cleanup holds, from the server's founding row", async () => {
    const projectId = await newProject();
    await newServer(projectId);
    assert.ok((await projectAdminCredentials(db.pool, kek, projectId)).ok);
    const auth = await addDatabase(db.pool, projectId, 'main', 'auth');
    assert.ok(auth.ok);
    const credentials = await projectAdminCredentials(db.pool, kek, projectId);
    assert.ok(credentials.ok);
    assert.equal(credentials.value.length, 1, 'one oup_admin per server');
    const { rows } = await db.pool.query<{ has: boolean }>('select admin_password is not null as has from postgres_servers where id = $1', [auth.value.serverId]);
    assert.equal(rows[0]?.has, true, "kept on the server's row");
    const row = (await listDatabaseRows(db.pool)).find((r) => r.database.id === auth.value.id);
    assert.equal(row?.cleanup, true);
});

test('a restored server copies every Database the source held at the time, with their Postgres names, and none of the names it brings back retired', async () => {
    const projectId = await newProject();
    const main = await newServer(projectId);
    const auth = await addDatabase(db.pool, projectId, 'main', 'auth');
    assert.ok(auth.ok);
    const gone = await addDatabase(db.pool, projectId, 'main', 'gone');
    assert.ok(gone.ok);
    // Deleted after the time restored to: it is in the copy. Postgres's clock, which stamps the rows: a container's may run ahead of this one's.
    const at = (await db.pool.query<{ at: Date }>('select clock_timestamp() as at')).rows[0]?.at ?? new Date();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await deleteDatabase(db.pool, projectId, gone.value.id), true);
    const held = await databasesAt(db.pool, main.serverId, at);
    assert.deepEqual(held.map((database) => database.name), ['main', 'auth', 'gone']);

    const restored = await restoreServer(
        db.pool,
        projectId,
        {
            name: 'copy',
            source: main.serverId,
            targetTime: at.toISOString(),
            homeSite: 'hetzner-fsn1',
            memoryMb: 512,
            storageGb: 2,
            tier: 'production',
            // As if the source had been upgraded to 19 since: the time is in its archive of 18 (decision 216).
            archive: { serverName: `db-${main.serverId}`, version: 18 },
        },
        held.map((source) => ({ source, id: randomUUID(), sealedPassword: undefined })),
    );
    assert.ok(restored.ok);
    assert.deepEqual(restored.value.databases.map((database) => database.name), ['main-copy', 'auth-copy', 'gone-copy']);
    const rows = (await listDatabaseRows(db.pool)).filter((row) => row.server?.id === restored.value.id);
    assert.deepEqual(
        rows.map((row) => [row.database.postgresName, row.database.restoredFrom?.databaseId, row.setUp, row.restoring]),
        [
            ['main', main.id, true, true],
            ['auth', auth.value.id, true, true],
            ['gone', gone.value.id, true, true],
        ],
    );
    assert.deepEqual(rows[0]?.server?.restoringFrom, { serverId: main.serverId, targetTime: at.toISOString(), serverName: `db-${main.serverId}` });
    assert.equal(restored.value.postgresVersion, 18, "the archive's major");
    assert.equal(rows[0]?.server?.archiveVersion, 18);
    assert.deepEqual(rows[0]?.server?.retiredPostgresNames, [], "'gone' was alive then");
    assert.equal(rows[0]?.server?.initdbName, 'main');
});

test("a retired name is freed once Postgres has neither its database nor its roles; the bootstrap name's owner is not asked about", async () => {
    const projectId = await newProject();
    const main = await newServer(projectId);
    assert.ok((await projectAdminCredentials(db.pool, kek, projectId)).ok);
    const auth = await addDatabase(db.pool, projectId, 'main', 'auth');
    assert.ok(auth.ok);
    await db.pool.query('update databases set setup_at = now() where id = $1', [auth.value.id]);
    assert.equal(await deleteDatabase(db.pool, projectId, main.id), true, 'the bootstrap database');
    const extra = await addDatabase(db.pool, projectId, 'main', 'extra');
    assert.ok(extra.ok);
    assert.equal(await deleteDatabase(db.pool, projectId, extra.value.id), true);
    const retired = async () => (await db.pool.query<{ r: string[] }>('select retired_postgres_names as r from postgres_servers where id = $1', [main.serverId])).rows[0]?.r;
    assert.deepEqual(await retired(), ['main', 'extra']);

    const calls: LeftoversCall[] = [];
    const left = new Map([['main', 1], ['extra', 0]]);
    await retiredNamesPass({ pool: db.pool, kek, log: () => undefined, readLeftovers: async (call) => (calls.push(call), ok(left.get(call.postgresName) ?? 0)) });
    assert.deepEqual(
        calls.map((call) => [call.database, call.postgresName, call.roles]),
        [
            ['auth', 'main', ['oup_connect_main', 'oup_read_main', 'oup_write_main']],
            ['auth', 'extra', ['oup_owner_extra', 'oup_connect_extra', 'oup_read_extra', 'oup_write_extra']],
        ],
        'asked from a live database of the server; the bootstrap owner stays',
    );
    assert.deepEqual(await retired(), ['main'], "'main' still has its database");
    const again = await addDatabase(db.pool, projectId, 'main', 'extra');
    assert.ok(again.ok, 'the name is free again');
});
