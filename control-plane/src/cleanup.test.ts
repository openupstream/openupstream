import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { BackupStore } from './backups.js';
import { type CleanupDeps, cleanupPass, retentionInterval } from './cleanup.js';
import { listDatabaseRows } from './databases/rows.js';
import type { ClusterStatus, ControlPlaneKube, ObjectRef } from './kube.js';
import { err, ok } from './result.js';
import { insertDatabase } from './testing/databases.js';
import { type TestDatabase, createTestDatabase } from './testing/postgres.js';
import { type FakeStorage, fakeStorage } from './testing/storage.js';

let db: TestDatabase;
let accountId: string;

/** Records removes and prefix deletes; fails the kinds and prefixes listed. */
/** What the fake Kubernetes reports per Cluster name. */
const clusters = new Map<string, ClusterStatus>();

const fakes = () => {
    const removed: string[] = [];
    const prefixes: string[] = [];
    const failKinds = new Set<string>();
    let failBackups = false;
    const kube: ControlPlaneKube = {
        readCluster: async (_namespace, name) => ok(clusters.get(name)),
        readRecoveryWindow: async () => ok(undefined),
        storageCapacity: async () => ok(undefined),
        volumeNodes: async () => ok([]),
        nodeFree: async () => ok(undefined),
        readAllocation: async () => ok({ nodes: [], pods: [] }),
        podsResizing: async () => ok(0),
        growVolumes: async () => ok([]),
        readDeployment: async () => ok(undefined),
        readCronJob: async () => ok(undefined),
        createJob: async () => err('not in this test'),
        listJobs: async () => ok([]),
        deleteJob: async () => ok('not-found'),
        listPods: async () => ok([]),
        listPodTimes: async () => ok([]),
        listPodEvents: async () => ok([]),
        nodeSite: async () => ok(undefined),
        listNodes: async () => ok([]),
        podLog: async () => err('not in this test'),
        remove: async (ref: ObjectRef) => {
            if (failKinds.has(ref.kind)) {
                return err('forbidden');
            }
            removed.push(`${ref.kind} ${ref.namespace === undefined ? '' : `${ref.namespace}/`}${ref.name}`);
            return ok(undefined);
        },
        applySecret: async () => ok('applied'),
    };
    const backups: BackupStore = {
        deletePrefix: async (prefix) => {
            if (failBackups) {
                return err('503 Slow Down');
            }
            prefixes.push(prefix);
            return ok(3);
        },
    };
    const storage = fakeStorage();
    return {
        removed,
        prefixes,
        storage,
        failKinds,
        failBackupsWith: (fail: boolean) => {
            failBackups = fail;
        },
        deps: (logs: Record<string, unknown>[] = []): CleanupDeps => ({
            pool: db.pool,
            kube,
            backups,
            clusterId: 'cluster-b',
            storage,
            retention: '7 days',
            log: (entry) => logs.push(entry),
        }),
    };
};

before(async () => {
    db = await createTestDatabase();
    const { rows } = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('Acme') returning id`);
    accountId = rows[0]?.id ?? '';
});

after(async () => {
    await db.close();
});

let projectId: string;
let databaseId: string;

beforeEach(async () => {
    const project = await db.pool.query<{ id: string }>(
        `insert into projects (account_id, name) values ($1, 'p-' || substr(md5(random()::text), 1, 8)) returning id`,
        [accountId],
    );
    projectId = project.rows[0]?.id ?? '';
    databaseId = await insertDatabase(db.pool, { projectId, name: 'orders' });
});

/** The Database's server (decision 189): what the cleanup removes the objects and backups of. */
const row = async (id: string) =>
    (await db.pool.query<{ objects_removed_at: Date | null }>('select objects_removed_at from postgres_servers where id = $1', [id])).rows[0];
/** Deletes the Database and its server, `interval` ago; with `objectsRemoved`, their objects are gone already. */
const ageDeletion = (id: string, interval: string, objectsRemoved = false) =>
    db.pool.query(
        `with d as (update databases set deleted_at = now() - $2::interval where server_id = $1)
         update postgres_servers set deleted_at = now() - $2::interval, objects_removed_at = case when $3 then now() else objects_removed_at end where id = $1`,
        [id, interval, objectsRemoved],
    );

test('a Key pending deletion is erased once its 7 days are over, not before', async () => {
    const { deps } = fakes();
    await db.pool.query(`insert into project_data_keys (project_id, kek_id, wrapped_key) values ($1, 'kek-1', '\\x00')`, [projectId]);
    const inserted = await db.pool.query<{ id: string }>(
        `insert into keys (project_id, name, deleted_at) values ($1, 'old', now() - interval '8 days'), ($1, 'recent', now() - interval '6 days'), ($1, 'live', null) returning id`,
        [projectId],
    );
    await db.pool.query(`insert into key_versions (key_id, version, material) select id, 1, '\\x00' from keys where project_id = $1`, [projectId]);
    const logs: Record<string, unknown>[] = [];
    await cleanupPass(deps(logs));
    const left = await db.pool.query<{ name: string }>('select name from keys where project_id = $1 order by name', [projectId]);
    assert.deepEqual(left.rows.map((key) => key.name), ['live', 'recent']);
    assert.equal((await db.pool.query('select 1 from key_versions where key_id = $1', [inserted.rows[0]?.id])).rowCount, 0);
    assert.deepEqual(logs.filter((entry) => String(entry.msg).includes('Keys')), [{ msg: 'cleanup: Keys erased after their deletion wait', count: 1 }]);
});

test('a live Database is left alone', async () => {
    const { removed, prefixes, deps } = fakes();
    await cleanupPass(deps());
    assert.ok(!removed.some((entry) => entry.includes(databaseId)));
    assert.deepEqual(prefixes, []);
});

test('a deleted Database loses its running objects at once, keeps its backups until the retention passes', async () => {
    const { removed, prefixes, deps } = fakes();
    await ageDeletion(databaseId, '0 seconds');
    await cleanupPass(deps());
    const namespace = `project-${projectId}`;
    const running = [
        `ScheduledBackup ${namespace}/db-${databaseId}`,
        `Pooler ${namespace}/db-${databaseId}-pooler`,
        `Pooler ${namespace}/db-${databaseId}-pooler-ro`,
        `Cluster ${namespace}/db-${databaseId}`,
        `Secret ${namespace}/db-${databaseId}-app`,
        `Secret ${namespace}/db-${databaseId}-app-scram`,
        `Secret ${namespace}/db-${databaseId}-admin`,
        // Its CloudNativePG Database resource (decision 189).
        `Database ${namespace}/db-${databaseId}`,
    ];
    assert.deepEqual(removed, running);
    assert.deepEqual(prefixes, []);

    // Within the grace period an operator pass that still saw the row may
    // re-apply the objects, so they are removed again on every pass.
    assert.equal((await row(databaseId))?.objects_removed_at, null);
    await cleanupPass(deps());
    assert.deepEqual(removed, [...running, ...running]);

    // After it, that is recorded once and not repeated.
    await ageDeletion(databaseId, '6 minutes');
    await cleanupPass(deps());
    assert.notEqual((await row(databaseId))?.objects_removed_at, null);
    removed.length = 0;

    // Within the retention window nothing more happens.
    await ageDeletion(databaseId, '6 days');
    await cleanupPass(deps());
    assert.equal(removed.length, 0);
    assert.ok(await row(databaseId));

    // After it, the backups, the ObjectStore and the row go.
    await ageDeletion(databaseId, '8 days');
    await cleanupPass(deps());
    assert.deepEqual(prefixes, [`${namespace}/db-${databaseId}/`]);
    assert.deepEqual(removed, [`ObjectStore ${namespace}/db-${databaseId}`, `ObjectStore ${namespace}/db-${databaseId}-origin`]);
    assert.equal(await row(databaseId), undefined);
});

test('the backups of a deleted server that was upgraded go with every major it archived (decision 220)', async () => {
    const { prefixes, deps } = fakes();
    // Created on 17, upgraded to 18, then a try at 19 that failed.
    await db.pool.query(
        `update postgres_servers set postgres_version = 18, archive_version = 17, previous_postgres_version = 17, upgraded_at = now() - interval '1 day',
                upgrade_finished_at = now(), failed_upgrade_version = 19, failed_upgrade_at = now() where id = $1`,
        [databaseId],
    );
    await ageDeletion(databaseId, '8 days', true);
    await cleanupPass(deps());
    const namespace = `project-${projectId}`;
    assert.deepEqual(prefixes, [`${namespace}/db-${databaseId}/`, `${namespace}/db-${databaseId}-pg18/`, `${namespace}/db-${databaseId}-pg19/`]);
});

test('an unfinished restore keeps its source from being purged; a ready instance finishes it', async () => {
    const { prefixes, deps } = fakes();
    await ageDeletion(databaseId, '8 days', true);
    const restoredId = await insertDatabase(db.pool, { projectId, name: 'copy', restoreSourceId: databaseId });
    const finishedAt = async () =>
        (await db.pool.query<{ restore_finished_at: Date | null }>('select restore_finished_at from postgres_servers where id = $1', [restoredId])).rows[0]
            ?.restore_finished_at;
    const restoring = async () => (await listDatabaseRows(db.pool)).find((r) => r.database.id === restoredId)?.restoring;

    clusters.set(`db-${restoredId}`, { instances: 2, readyInstances: 0, ready: false });
    await cleanupPass(deps());
    assert.deepEqual(prefixes, [], 'its recovery may still read the archive');
    assert.ok(await row(databaseId));
    assert.equal(await finishedAt(), null);
    assert.equal(await restoring(), true);

    clusters.set(`db-${restoredId}`, { instances: 2, readyInstances: 1, ready: false });
    await cleanupPass(deps());
    assert.notEqual(await finishedAt(), null);
    assert.equal(await restoring(), undefined, 'the operator renders it like any other Database');
    assert.deepEqual(prefixes, [`project-${projectId}/db-${databaseId}/`], 'and the source can go');
    assert.equal(await row(databaseId), undefined);
    clusters.delete(`db-${restoredId}`);
});

test('a server names the cluster it has a ready instance in; one restored from a lost cluster names that one until it is recovered (decision 235)', async () => {
    const { deps } = fakes();
    const archiveCluster = async (id: string) =>
        (await db.pool.query<{ archive_cluster_id: string | null }>('select archive_cluster_id from postgres_servers where id = $1', [id])).rows[0]?.archive_cluster_id;
    const told = async (id: string) => (await listDatabaseRows(db.pool)).find((r) => r.database.id === id)?.server?.archiveClusterId;
    const logs: Record<string, unknown>[] = [];

    // A new server: nothing until an instance is ready, then this cluster.
    const fresh = await insertDatabase(db.pool, { projectId, name: 'fresh' });
    await cleanupPass(deps(logs));
    assert.equal(await archiveCluster(fresh), null, 'no Cluster yet');
    assert.equal(await told(fresh), undefined);
    clusters.set(`db-${fresh}`, { instances: 2, readyInstances: 0, ready: false });
    await cleanupPass(deps(logs));
    assert.equal(await archiveCluster(fresh), null);
    clusters.set(`db-${fresh}`, { instances: 2, readyInstances: 1, ready: false });
    await cleanupPass(deps(logs));
    assert.equal(await archiveCluster(fresh), 'cluster-b');
    assert.equal(await told(fresh), 'cluster-b');

    // Its row restored into another cluster: the operator is told the lost one until the server runs here.
    await db.pool.query(`update postgres_servers set archive_cluster_id = 'cluster-a' where id = $1`, [fresh]);
    clusters.delete(`db-${fresh}`);
    await cleanupPass(deps(logs));
    assert.equal(await told(fresh), 'cluster-a');
    clusters.set(`db-${fresh}`, { instances: 2, readyInstances: 0, ready: false });
    await cleanupPass(deps(logs));
    assert.equal(await told(fresh), 'cluster-a', 'still recovering');
    assert.equal(logs.some((entry) => entry['msg'] === 'cleanup: server recovered from a lost cluster'), false);
    clusters.set(`db-${fresh}`, { instances: 2, readyInstances: 1, ready: false });
    await cleanupPass(deps(logs));
    assert.equal(await told(fresh), 'cluster-b');
    assert.ok(logs.some((entry) => entry['msg'] === 'cleanup: server recovered from a lost cluster' && entry['from'] === 'cluster-a'));
    // A development server has no archive: it is said to have started empty, not to be recovered.
    await db.pool.query(`update postgres_servers set archive_cluster_id = 'cluster-a', tier = 'development' where id = $1`, [fresh]);
    await cleanupPass(deps(logs));
    assert.equal(await told(fresh), 'cluster-b');
    assert.ok(logs.some((entry) => entry['msg'] === 'cleanup: development server started empty after a cluster loss' && entry['database'] === fresh));
    clusters.delete(`db-${fresh}`);
});

test('a restore that never finished stops holding its source back after a day', async () => {
    const { prefixes, deps } = fakes();
    await ageDeletion(databaseId, '8 days', true);
    await insertDatabase(db.pool, { projectId, name: 'stuck', restoreSourceId: databaseId, createdAt: new Date(Date.now() - 25 * 3600_000) });
    await cleanupPass(deps());
    assert.deepEqual(prefixes, [`project-${projectId}/db-${databaseId}/`]);
});

test('a failed step is not recorded and is retried by the next pass', async () => {
    const { removed, prefixes, failKinds, failBackupsWith, deps } = fakes();
    const logs: Record<string, unknown>[] = [];
    await ageDeletion(databaseId, '6 minutes');
    failKinds.add('Cluster');
    await cleanupPass(deps(logs));
    assert.equal((await row(databaseId))?.objects_removed_at, null);
    assert.ok(logs.some((entry) => entry['msg'] === 'cleanup: cannot remove Database objects'));

    failKinds.clear();
    await cleanupPass(deps(logs));
    assert.notEqual((await row(databaseId))?.objects_removed_at, null);

    await ageDeletion(databaseId, '8 days');
    failBackupsWith(true);
    await cleanupPass(deps(logs));
    assert.ok(await row(databaseId), 'the row stays while the backups are still there');
    assert.ok(!removed.some((entry) => entry.startsWith('ObjectStore')));

    failBackupsWith(false);
    await cleanupPass(deps(logs));
    assert.equal(await row(databaseId), undefined);
    assert.equal(prefixes.length, 1);
});

const deleteProject = (age: string) =>
    db.pool.query(
        `with p as (update projects set deleted_at = now() - $2::interval where id = $1 returning id, deleted_at),
         s as (update postgres_servers s set deleted_at = p.deleted_at from p where s.project_id = p.id)
         update databases d set deleted_at = p.deleted_at from p where d.project_id = p.id`,
        [projectId, age],
    );
const namespaceRemovedAt = async () =>
    (await db.pool.query<{ namespace_removed_at: Date | null }>('select namespace_removed_at from projects where id = $1', [projectId])).rows[0]
        ?.namespace_removed_at;
const removals = (removed: readonly string[]) => removed.filter((entry) => entry === `Namespace project-${projectId}`).length;

test("a deleted Project's namespace goes once the operators are past it, its rows when its last Database's retention is over", async () => {
    const { removed, deps } = fakes();
    await deleteProject('0 minutes');
    await cleanupPass(deps());
    assert.equal(removals(removed), 0, 'an operator pass that still saw its rows may apply to it');
    assert.equal(await namespaceRemovedAt(), null);

    // After the grace, with its Database's objects removed in the same pass:
    // the namespace goes, with its Services, Jobs and database tunnel.
    await db.pool.query(`update projects set deleted_at = now() - interval '6 minutes' where id = $1`, [projectId]);
    await ageDeletion(databaseId, '6 minutes');
    await cleanupPass(deps());
    assert.equal(removals(removed), 1);
    assert.notEqual(await namespaceRemovedAt(), null);
    assert.equal((await db.pool.query('select 1 from projects where id = $1', [projectId])).rowCount, 1, 'its Database is still within the retention window');

    await cleanupPass(deps());
    assert.equal(removals(removed), 1, 'recorded, not repeated');

    await ageDeletion(databaseId, '8 days');
    await cleanupPass(deps());
    assert.equal((await db.pool.query('select 1 from projects where id = $1', [projectId])).rowCount, 0);
});

test("a deleted Project's namespace waits for its Databases' objects; a failed removal is retried", async () => {
    const { removed, failKinds, deps } = fakes();
    const logs: Record<string, unknown>[] = [];
    await deleteProject('6 minutes');
    failKinds.add('Cluster');
    await cleanupPass(deps(logs));
    assert.equal(removals(removed), 0, "its Database's Cluster is not removed yet");

    failKinds.clear();
    failKinds.add('Namespace');
    await cleanupPass(deps(logs));
    assert.equal(await namespaceRemovedAt(), null);
    assert.ok(logs.some((entry) => entry['msg'] === 'cleanup: cannot remove namespace'));

    failKinds.clear();
    await cleanupPass(deps(logs));
    assert.equal(removals(removed), 1);
    assert.notEqual(await namespaceRemovedAt(), null);
});

/** A Bucket of the current Project, created in the fake Garage first, as the API does. */
const createBucket = async (storage: FakeStorage, name: string) => {
    const created = await storage.createBucket(name);
    assert.ok(created.ok);
    const { rows } = await db.pool.query<{ id: string }>(
        'insert into buckets (project_id, name, garage_bucket_id, access_key_id) values ($1, $2, $3, $4) returning id',
        [projectId, name, created.value.bucketId, created.value.accessKeyId],
    );
    return rows[0]?.id ?? '';
};
const bucketRow = async (id: string) => (await db.pool.query('select 1 from buckets where id = $1', [id])).rowCount === 1;

test('a deleted Bucket is deleted from Garage at once, then its row; a failure is retried', async () => {
    const { storage, deps } = fakes();
    const logs: Record<string, unknown>[] = [];
    const live = await createBucket(storage, `live-${projectId.slice(0, 8)}`);
    const doomed = await createBucket(storage, `doomed-${projectId.slice(0, 8)}`);
    await db.pool.query('update buckets set deleted_at = now() where id = $1', [doomed]);

    storage.down = true;
    await cleanupPass(deps(logs));
    assert.ok(await bucketRow(doomed), 'the row stays while Garage still has the bucket');
    assert.ok(logs.some((entry) => entry['msg'] === 'cleanup: cannot delete Bucket from Garage'));

    storage.down = false;
    await cleanupPass(deps(logs));
    assert.equal(await bucketRow(doomed), false);
    assert.ok(await bucketRow(live));
    assert.deepEqual([...storage.buckets.keys()], [`live-${projectId.slice(0, 8)}`]);
});

test('the key of a Bucket from before decision 165 becomes an owner once; a failure is retried', async () => {
    const { storage, deps } = fakes();
    const logs: Record<string, unknown>[] = [];
    const old = await createBucket(storage, `old-${projectId.slice(0, 8)}`);
    const gone = await createBucket(storage, `gone-${projectId.slice(0, 8)}`);
    await db.pool.query('update buckets set deleted_at = now() where id = $1', [gone]);
    const isOwner = async (id: string) =>
        (await db.pool.query<{ key_is_owner: boolean }>('select key_is_owner from buckets where id = $1', [id])).rows[0]?.key_is_owner;
    const garageId = (name: string) => storage.buckets.get(`${name}-${projectId.slice(0, 8)}`)?.bucketId ?? '';
    const [oldGarageId, goneGarageId] = [garageId('old'), garageId('gone')];

    storage.down = true;
    await cleanupPass(deps(logs));
    assert.equal(await isOwner(old), false);
    assert.ok(logs.some((entry) => entry['msg'] === 'cleanup: cannot make the key an owner of its Bucket'));

    storage.down = false;
    await cleanupPass(deps(logs));
    await cleanupPass(deps(logs));
    assert.equal(await isOwner(old), true);
    assert.equal(storage.owners.filter((id) => id === oldGarageId).length, 1, 'granted once');
    assert.ok(!storage.owners.includes(goneGarageId), 'a deleted Bucket is only purged');
});

test("a deleted Project's row waits for its Buckets too", async () => {
    const { storage, removed, deps } = fakes();
    const bucket = await createBucket(storage, `p-${projectId.slice(0, 8)}`);
    await db.pool.query(
        `with p as (update projects set deleted_at = now() where id = $1 returning id, deleted_at),
         d as (update databases d set deleted_at = p.deleted_at - interval '8 days' from p where d.project_id = p.id),
         s as (update postgres_servers s set deleted_at = p.deleted_at - interval '8 days' from p where s.project_id = p.id)
         update buckets b set deleted_at = p.deleted_at from p where b.project_id = p.id`,
        [projectId],
    );
    storage.down = true;
    await cleanupPass(deps());
    await cleanupPass(deps());
    assert.ok(!removed.includes(`Namespace project-${projectId}`), 'its Bucket is still in Garage');
    assert.equal((await db.pool.query('select 1 from projects where id = $1', [projectId])).rowCount, 1);

    storage.down = false;
    await cleanupPass(deps());
    assert.equal(await bucketRow(bucket), false);
    assert.ok(removed.includes(`Namespace project-${projectId}`));
    assert.equal((await db.pool.query('select 1 from projects where id = $1', [projectId])).rowCount, 0);
});

/** A component of the Project uploaded `age` ago (a Postgres interval); its digest. */
const insertComponent = async (age: string, fill: string): Promise<string> => {
    const digest = `sha256:${fill.repeat(64)}`;
    await db.pool.query(
        `insert into function_components (project_id, digest, bytes, size_bytes, created_at) values ($1, $2, '\\x0061736d0d000100', 8, now() - $3::interval)`,
        [projectId, digest, age],
    );
    return digest;
};
const componentRow = async (digest: string) =>
    (await db.pool.query('select 1 from function_components where project_id = $1 and digest = $2', [projectId, digest])).rowCount === 1;

test('a component no Function names goes a day after its upload; one a Function names stays (decision 216)', async () => {
    const { deps } = fakes();
    const logs: Record<string, unknown>[] = [];
    const unused = await insertComponent('25 hours', 'a');
    const fresh = await insertComponent('23 hours', 'b');
    const named = await insertComponent('30 days', 'c');
    await db.pool.query(`insert into functions (project_id, name, component_digest) values ($1, 'router', $2)`, [projectId, named]);
    await cleanupPass(deps(logs));
    assert.equal(await componentRow(unused), false);
    assert.ok(await componentRow(fresh), 'uploaded less than a day ago');
    assert.ok(await componentRow(named), 'a Function runs it');
    assert.ok(logs.some((entry) => entry['msg'] === 'cleanup: unused Function components deleted' && entry['count'] === 1));
});

test("a deleted Project's Bucket is purged although its Function still names it as an origin", async () => {
    const { storage, removed, deps } = fakes();
    const bucket = await createBucket(storage, `fo-${projectId.slice(0, 8)}`);
    const digest = await insertComponent('1 hour', 'd');
    const { rows } = await db.pool.query<{ id: string }>(`insert into functions (project_id, name, component_digest) values ($1, 'edge', $2) returning id`, [projectId, digest]);
    await db.pool.query(`insert into function_origins (function_id, project_id, name, bucket_id) values ($1, $2, 'site', $3)`, [rows[0]?.id, projectId, bucket]);
    await db.pool.query(
        `with p as (update projects set deleted_at = now() where id = $1 returning id, deleted_at),
         d as (update databases d set deleted_at = p.deleted_at - interval '8 days' from p where d.project_id = p.id),
         s as (update postgres_servers s set deleted_at = p.deleted_at - interval '8 days' from p where s.project_id = p.id)
         update buckets b set deleted_at = p.deleted_at from p where b.project_id = p.id`,
        [projectId],
    );
    await cleanupPass(deps());
    assert.equal(await bucketRow(bucket), false);
    assert.ok(removed.includes(`Namespace project-${projectId}`));
    assert.equal((await db.pool.query('select 1 from functions where project_id = $1', [projectId])).rowCount, 0, 'gone with its Project');
});

test('retention in days, as the DatabaseConfig writes it', () => {
    assert.equal(retentionInterval('30d'), '30 days');
    assert.equal(retentionInterval('7d'), '7 days');
    assert.equal(retentionInterval('7 days'), undefined);
    assert.equal(retentionInterval('1w'), undefined);
});

test('a Database deleted from a server that lives on loses its own objects, the server keeps running (decision 189)', async () => {
    const { removed, prefixes, deps } = fakes();
    const added = (
        await db.pool.query<{ id: string }>(
            `insert into databases (project_id, name, server_id, deleted_at) values ($1, 'auth', $2, now() - interval '6 minutes') returning id`,
            [projectId, databaseId],
        )
    ).rows[0]?.id ?? '';
    await cleanupPass(deps());
    const namespace = `project-${projectId}`;
    assert.deepEqual(removed, [
        `Pooler ${namespace}/db-${added}-pooler`,
        `Pooler ${namespace}/db-${added}-pooler-ro`,
        `Database ${namespace}/db-${added}`,
        `Secret ${namespace}/db-${added}-app`,
        `Secret ${namespace}/db-${added}-app-scram`,
        `Service ${namespace}/db-${added}-rw`,
    ]);
    assert.deepEqual(prefixes, [], 'the backups are the server\'s');
    const { rows } = await db.pool.query<{ objects_removed_at: Date | null }>('select objects_removed_at from databases where id = $1', [added]);
    assert.notEqual(rows[0]?.objects_removed_at, null, 'recorded once past the grace period');
    removed.length = 0;
    await cleanupPass(deps());
    assert.deepEqual(removed, [], 'and not removed again');
});
