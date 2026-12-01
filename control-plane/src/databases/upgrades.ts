/**
 * What follows a Postgres server's major upgrade (decision 216), one step
 * of each cleanup pass:
 *
 * 1. an upgrade whose Cluster runs the new major is recorded as finished;
 * 2. an upgrade whose `pg_upgrade` Job failed is undone: the server is
 *    given its previous major again, so the operator renders the old image
 *    and archive, which CloudNativePG takes as the rollback (it deletes the
 *    failed Job; `pg_upgrade --link` left the old data directory as it was).
 *    The server records the failure, which the API shows;
 * 3. the retention window after an upgrade, the archives of the majors
 *    before it are deleted: nothing restores from them any more.
 *
 * Every step is idempotent and recorded only after it succeeded.
 */
import { archivePrefix, archiveServerName, clusterName, projectNamespace } from '@openupstream/sdk';
import type pg from 'pg';
import type { BackupStore } from '../backups.js';
import type { ClusterStatus, ControlPlaneKube, KubeJob } from '../kube.js';

export interface UpgradeDeps {
    readonly pool: pg.Pool;
    readonly kube: Pick<ControlPlaneKube, 'readCluster' | 'listJobs'>;
    readonly backups: BackupStore;
    /** How long backups are kept, as a Postgres interval. */
    readonly retention: string;
    readonly log: (entry: Record<string, unknown>) => void;
}

/** CloudNativePG's name for the Job running `pg_upgrade`: `<primary pod>-major-upgrade`. */
export const isUpgradeJob = (job: Pick<KubeJob, 'metadata'>): boolean => job.metadata.name.endsWith('-major-upgrade');

const failed = (job: KubeJob): boolean => (job.status?.conditions ?? []).some((condition) => condition.type === 'Failed' && condition.status === 'True');

/** What became of an upgrade that is not recorded as finished, from its Cluster and its Jobs. */
export type UpgradeOutcome = 'finished' | 'failed' | 'running';

export const upgradeOutcome = (cluster: ClusterStatus | undefined, jobs: readonly KubeJob[], version: number): UpgradeOutcome => {
    if (cluster?.runningVersion === version && cluster.readyInstances > 0) {
        return 'finished';
    }
    return jobs.some((job) => isUpgradeJob(job) && failed(job)) ? 'failed' : 'running';
};

interface UpgradingRow {
    id: string;
    project_id: string;
    postgres_version: number;
    previous_postgres_version: number | null;
}

async function followUpgrades(deps: UpgradeDeps): Promise<void> {
    const { rows } = await deps.pool.query<UpgradingRow>(
        `select id, project_id, postgres_version, previous_postgres_version from postgres_servers
         where upgraded_at is not null and upgrade_finished_at is null and deleted_at is null`,
    );
    for (const row of rows) {
        const namespace = projectNamespace(row.project_id);
        const cluster = await deps.kube.readCluster(namespace, clusterName(row));
        const jobs = await deps.kube.listJobs(namespace, `cnpg.io/cluster=${clusterName(row)}`);
        if (!cluster.ok || !jobs.ok) {
            deps.log({ msg: 'cleanup: cannot read an upgrading server', server: row.id, error: cluster.ok ? (jobs.ok ? '' : jobs.error) : cluster.error });
            continue;
        }
        const outcome = upgradeOutcome(cluster.value, jobs.value, row.postgres_version);
        if (outcome === 'finished') {
            await deps.pool.query('update postgres_servers set upgrade_finished_at = now() where id = $1 and postgres_version = $2', [row.id, row.postgres_version]);
            deps.log({ msg: 'cleanup: upgrade finished', server: row.id, postgresVersion: row.postgres_version });
        } else if (outcome === 'failed' && row.previous_postgres_version !== null) {
            await deps.pool.query(
                `update postgres_servers set postgres_version = previous_postgres_version, previous_postgres_version = null, upgrade_finished_at = now(),
                        failed_upgrade_version = postgres_version, failed_upgrade_at = now()
                 where id = $1 and postgres_version = $2`,
                [row.id, row.postgres_version],
            );
            deps.log({ msg: 'cleanup: upgrade failed, previous major given back', server: row.id, failed: row.postgres_version, postgresVersion: row.previous_postgres_version });
        }
    }
}

interface OldArchivesRow {
    id: string;
    project_id: string;
    postgres_version: number;
    archive_version: number;
}

/** The archives of every major a server ran before `version`, from the one it was created with. */
export const oldArchiveNames = (server: { readonly id: string }, version: number, archiveVersion: number): string[] =>
    Array.from({ length: Math.max(0, version - archiveVersion) }, (_, index) => archiveServerName(server, archiveVersion + index, archiveVersion));

async function deleteOldArchives(deps: UpgradeDeps): Promise<void> {
    const { rows } = await deps.pool.query<OldArchivesRow>(
        `select id, project_id, postgres_version, archive_version from postgres_servers
         where upgrade_finished_at < now() - $1::interval and old_archives_deleted_at is null and deleted_at is null`,
        [deps.retention],
    );
    for (const row of rows) {
        let failure: string | undefined;
        for (const serverName of oldArchiveNames(row, row.postgres_version, row.archive_version)) {
            const deleted = await deps.backups.deletePrefix(archivePrefix(row.project_id, serverName));
            failure = deleted.ok ? failure : deleted.error;
        }
        if (failure !== undefined) {
            deps.log({ msg: 'cleanup: cannot delete the archives from before an upgrade', server: row.id, error: failure });
            continue;
        }
        await deps.pool.query('update postgres_servers set old_archives_deleted_at = now() where id = $1 and postgres_version = $2', [row.id, row.postgres_version]);
        deps.log({ msg: 'cleanup: archives from before an upgrade deleted', server: row.id });
    }
}

export async function upgradesPass(deps: UpgradeDeps): Promise<void> {
    await followUpgrades(deps);
    await deleteOldArchives(deps);
}
