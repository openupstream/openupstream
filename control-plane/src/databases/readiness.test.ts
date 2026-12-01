import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { ClusterStatus } from '../kube.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { createService, listServiceRows } from '../services/store.js';
import { type Result, err, ok } from '../result.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { projectAdminCredentials } from './cleanup.js';
import { syncDefinitionRoles } from './definition-roles.js';
import { type LoginsCall, roleReadinessPass } from './readiness.js';
import { createDatabase } from './store.js';

let db: TestDatabase;
const kek: KeyEncryptionKey = { id: 'kek-1', key: randomBytes(32) };

before(async () => {
    db = await createTestDatabase();
});

after(async () => {
    await db.close();
});

/** A Project with a Database `main` and a Service `api` that names it with a role of its own. */
async function setup() {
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
        name: 'api',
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
    const definition = { kind: 'service' as const, id: service.value.id, name: 'api' };
    const name = (own: readonly string[]) => syncDefinitionRoles(db.pool, kek, projectId, definition, own);
    assert.ok((await name([database.value.id])).ok);
    const row = async () => (await listServiceRows(db.pool, 'hetzner-fsn1', projectId)).find((candidate) => candidate.service.id === service.value.id);
    return { projectId, databaseId: database.value.id, name, row };
}

const cluster = (rolesWithPassword: readonly string[]): ClusterStatus => ({ instances: 1, readyInstances: 1, ready: true, rolesWithPassword });
const logs: Record<string, unknown>[] = [];

/** A pass where Postgres answers `logins` and the Cluster's status lists `inStatus`; what each was asked is recorded. */
const passWith = (asked: { postgres: LoginsCall[]; clusters: string[] }, logins: (call: LoginsCall) => Result<readonly string[], string>, inStatus: readonly string[] = []) =>
    roleReadinessPass({
        pool: db.pool,
        kek,
        kube: {
            readCluster: async (_namespace, name) => {
                asked.clusters.push(name);
                return ok(cluster(inStatus));
            },
        },
        readLogins: async (call) => {
            asked.postgres.push(call);
            return logins(call);
        },
        log: (entry) => logs.push(entry),
    });

test('a Service waits for its role until Postgres, asked as oup_admin, says it is there with a login', async () => {
    const { projectId, databaseId, row } = await setup();
    const credentials = await projectAdminCredentials(db.pool, kek, projectId);
    assert.ok(credentials.ok);
    assert.deepEqual([(await row())?.held, (await row())?.databases[0]?.role], [true, undefined], 'stored, not confirmed');
    const asked = { postgres: [] as LoginsCall[], clusters: [] as string[] };
    await passWith(asked, () => ok([]), ['svc_api']);
    assert.equal((await row())?.held, true, 'not there yet; what the Cluster lists is not asked');
    assert.deepEqual(asked.clusters, []);
    assert.deepEqual(asked.postgres, [
        { host: `db-${databaseId}-rw.project-${projectId}.svc.cluster.local`, database: 'main', password: credentials.value[0]?.password, roles: ['svc_api'] },
    ]);
    await passWith(asked, () => err('connection refused'));
    assert.equal((await row())?.held, true, 'a Database that cannot be asked: asked again');
    assert.equal(logs.at(-1)?.['error'], 'connection refused');
    const logged = logs.length;
    await passWith(asked, () => err('connection refused'));
    assert.equal(logs.length, logged, 'logged when it starts, not every second');
    await passWith(asked, (call) => ok(call.roles));
    assert.deepEqual([(await row())?.held, (await row())?.databases[0]?.role?.name], [undefined, 'svc_api']);
    const before = asked.postgres.length;
    await passWith(asked, (call) => ok(call.roles));
    assert.equal(asked.postgres.length, before, 'a confirmed role is not asked about again');
});

test('a role whose login was taken away waits again when its Database is named again', async () => {
    const { projectId, databaseId, name, row } = await setup();
    assert.ok((await projectAdminCredentials(db.pool, kek, projectId)).ok);
    const asked = { postgres: [] as LoginsCall[], clusters: [] as string[] };
    await passWith(asked, (call) => ok(call.roles));
    assert.equal((await row())?.held, undefined);
    assert.ok((await name([])).ok);
    await passWith(asked, (call) => ok(call.roles));
    assert.equal(asked.postgres.length, 1, 'a role without a login is not waited for');
    assert.ok((await name([databaseId])).ok);
    assert.equal((await row())?.held, true, 'its login is not back yet');
    await passWith(asked, (call) => ok(call.roles));
    assert.equal((await row())?.held, undefined);
});

test("a Database without oup_admin is asked through its Cluster's status", async () => {
    const { databaseId, row } = await setup();
    await db.pool.query('update databases set cleanup = false where id = $1', [databaseId]);
    const asked = { postgres: [] as LoginsCall[], clusters: [] as string[] };
    await passWith(asked, () => err('never asked'), ['svc_other']);
    assert.equal((await row())?.held, true);
    await passWith(asked, () => err('never asked'), ['svc_other', 'svc_api']);
    assert.equal((await row())?.held, undefined);
    assert.deepEqual([asked.postgres, asked.clusters], [[], [`db-${databaseId}`, `db-${databaseId}`]]);
});
