// What follows a major upgrade (decision 220): finished, failed and undone,
// and the old archives deleted after the retention window.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ok } from '../result.js';
import type { ClusterStatus, KubeJob } from '../kube.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { createDatabase, upgradeServer } from './store.js';
import { getServer } from './servers.js';
import { oldArchiveNames, upgradeOutcome, upgradesPass } from './upgrades.js';

const id = '11111111-1111-4111-8111-111111111111';
const job = (name: string, failed: boolean): KubeJob => ({
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name, namespace: 'project-x' },
    status: { conditions: failed ? [{ type: 'Failed', status: 'True' }] : [] },
});
const running = (version: number, readyInstances = 2): ClusterStatus => ({ instances: 2, readyInstances, ready: readyInstances === 2, runningVersion: version });

describe('upgradeOutcome', () => {
    test('finished once the Cluster runs the new major with a ready instance', () => {
        assert.equal(upgradeOutcome(running(18), [], 18), 'finished');
        assert.equal(upgradeOutcome(running(18, 0), [], 18), 'running', 'the data directory is new, no instance is up yet');
        assert.equal(upgradeOutcome(running(17), [], 18), 'running');
        assert.equal(upgradeOutcome(undefined, [], 18), 'running');
    });

    test("failed when CloudNativePG's pg_upgrade Job failed, not another Job", () => {
        assert.equal(upgradeOutcome(running(17, 0), [job(`db-${id}-1-major-upgrade`, true)], 18), 'failed');
        assert.equal(upgradeOutcome(running(17, 0), [job(`db-${id}-1-major-upgrade`, false)], 18), 'running');
        assert.equal(upgradeOutcome(running(17, 0), [job(`db-${id}-1-snapshot-recovery`, true)], 18), 'running');
    });
});

test('the old archives: every major before the current one, from the one it was created with', () => {
    assert.deepEqual(oldArchiveNames({ id }, 17, 17), []);
    assert.deepEqual(oldArchiveNames({ id }, 18, 17), [`db-${id}`]);
    assert.deepEqual(oldArchiveNames({ id }, 19, 17), [`db-${id}`, `db-${id}-pg18`]);
});

describe('upgradesPass', () => {
    let db: TestDatabase;
    before(async () => {
        db = await createTestDatabase();
    });
    after(async () => db.close());

    const newServer = async (name: string) => {
        const account = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('acme-' || md5(random()::text)) returning id`);
        const project = await db.pool.query<{ id: string }>(`insert into projects (account_id, name) values ($1, 'shop') returning id`, [account.rows[0]?.id]);
        const projectId = project.rows[0]?.id ?? '';
        const created = await createDatabase(db.pool, projectId, { name, homeSite: 'hetzner-fsn1', memoryMb: 256, storageGb: 1, postgresVersion: 17 });
        assert.ok(created.ok);
        assert.equal(await upgradeServer(db.pool, projectId, created.value.serverId, 17, 18), true);
        assert.equal(await upgradeServer(db.pool, projectId, created.value.serverId, 17, 19), false, 'no longer on 17');
        return { projectId, serverId: created.value.serverId };
    };

    const deps = (cluster: ClusterStatus, jobs: KubeJob[], deleted: string[], retention = '14 days') => ({
        pool: db.pool,
        kube: { readCluster: async () => ok(cluster), listJobs: async () => ok(jobs) },
        backups: {
            deletePrefix: async (prefix: string) => {
                deleted.push(prefix);
                return ok(1);
            },
        },
        retention,
        log: () => undefined,
    });

    test('a failed pg_upgrade gives the server its previous major back and says so', async () => {
        const { projectId, serverId } = await newServer('broken');
        await upgradesPass(deps(running(17, 0), [job(`db-${serverId}-1-major-upgrade`, true)], []));
        const server = await getServer(db.pool, projectId, serverId);
        assert.equal(server?.postgresVersion, 17);
        assert.equal(server?.failedUpgrade?.postgresVersion, 18);
        assert.equal(await upgradeServer(db.pool, projectId, serverId, 17, 18), true, 'tried again');
        assert.equal((await getServer(db.pool, projectId, serverId))?.failedUpgrade, undefined, 'cleared by the next upgrade');
    });

    test('a finished upgrade is recorded; its old archive goes once the retention window has passed', async () => {
        const { projectId, serverId } = await newServer('done');
        const deleted: string[] = [];
        await upgradesPass(deps(running(17, 0), [], deleted));
        assert.equal((await db.pool.query('select upgrade_finished_at from postgres_servers where id = $1', [serverId])).rows[0]?.upgrade_finished_at, null, 'still running');
        await upgradesPass(deps(running(18), [], deleted));
        assert.equal(deleted.length, 0, 'kept for the retention window');
        await upgradesPass(deps(running(18), [], deleted, '0 days'));
        const ours = () => deleted.filter((prefix) => prefix.startsWith(`project-${projectId}/`));
        assert.deepEqual(ours(), [`project-${projectId}/db-${serverId}/`]);
        const row = (await db.pool.query('select old_archives_deleted_at, previous_postgres_version from postgres_servers where id = $1', [serverId])).rows[0];
        assert.notEqual(row?.old_archives_deleted_at, null);
        await upgradesPass(deps(running(18), [], deleted, '0 days'));
        assert.equal(ours().length, 1, 'once');
    });
});
