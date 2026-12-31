/**
 * Carries out deletes (ARCHITECTURE.md, decisions 48, 58 and 60). The API
 * only marks rows deleted; each pass then, in this order:
 *
 * 0. deletes the waitlist's addresses nobody confirmed in time (decision
 *    86), first, so a failing later step does not keep them, marks the
 *    Postgres roles of expired Account tokens to be dropped (decision 144),
 *    erases the Keys whose 7 days of pending deletion are over (decision
 *    167), deletes the key API's records older than 30 days (decision
 *    169), and deletes Functions' components no Function names that were
 *    uploaded more than a day ago (decision 216);
 * 1. removes a deleted Database's Cluster, Pooler and ScheduledBackup (with
 *    the Cluster go its volumes); it records that only once the deletion is
 *    older than OPERATOR_GRACE, because an operator pass that fetched its
 *    rows before the delete can still re-apply them until then; then
 *    removes a deleted Project's namespace once the deletion is older than
 *    OPERATOR_GRACE and its Databases' objects are removed (decision 188),
 *    with whatever still runs there: its Services, Jobs and database
 *    tunnel. Its rows stay for the steps below;
 * 2. once the retention window has passed, deletes its backups from the
 *    bucket (every major's archive, decision 220), then its ObjectStore, then its row. Until then it can be
 *    restored into a new Database; an unfinished restore from it, created
 *    within RESTORE_GRACE, holds this back, so its recovery still finds the
 *    archive. Before that, each pass follows the Postgres servers' major
 *    upgrades (databases/upgrades.ts, decision 221: finished, a failed one
 *    undone, the old major's archive deleted the retention window later),
 *    and records the restores whose Cluster has
 *    had a ready instance (decision 108): from then on the operator renders
 *    their Cluster without the source's ObjectStore, which CloudNativePG's
 *    Barman Cloud plugin would otherwise need for every reconcile, failover
 *    included;
 * 3. deletes a deleted Bucket's key, objects and Garage bucket, then its
 *    row (decision 82): unlike a Database, nothing of it is kept. A
 *    Function of a deleted Project may still name it as an origin; that
 *    origin goes with it;
 * 4. once a deleted Project has no Database or Bucket rows left, removes
 *    its namespace again (gone already, unless it was deleted before
 *    decision 188), then its row (which cascades to its Secrets and the
 *    like).
 *
 * Every step is idempotent and only recorded after it succeeded, so a failed
 * step is retried by the next pass.
 */
import { claimExpiringTokens, releaseTokenWarning } from './accounts/tokens.js';
import { tokenExpiryMessage } from './accounts/token-mail.js';
import type { Message } from './mail.js';
import type { Result } from './result.js';
import { deleteOldInvitations } from './accounts/invitations.js';
import { archivePrefix, backupPrefix, clusterName, databaseAdminSecret, databaseAppSecret, databaseAppVerifierSecret, poolerName, projectNamespace, readPoolerName } from '@openupstream/sdk';
import type pg from 'pg';
import type { BackupStore } from './backups.js';
import { oldArchiveNames, upgradesPass } from './databases/upgrades.js';
import type { ObjectStorage } from './garage.js';
import type { ControlPlaneKube, ObjectRef } from './kube.js';
import { dropExpiredTokenRoles } from './accounts/tokens.js';
import { purgeOldKeyCalls } from './keys/calls.js';
import { purgeOldMail } from './mail/events.js';
import { purgeDeletedKeys } from './keys/store.js';
import { purgeUnusedComponents } from './functions/store.js';
import { purgeUnconfirmed } from './waitlist/store.js';

export interface CleanupDeps {
    readonly pool: pg.Pool;
    readonly kube: ControlPlaneKube;
    readonly backups: BackupStore;
    /** This cluster's id, its folder in the backup bucket (BACKUP_PREFIX, decision 149). */
    readonly clusterId: string;
    readonly storage: ObjectStorage;
    /** How long a deleted Database's backups are kept, as a Postgres interval, e.g. `7 days`. */
    readonly retention: string;
    readonly log: (entry: Record<string, unknown>) => void;
    /** Sends the owners' warnings before a token expires (decision 214); undefined: no MAIL, none are sent. */
    readonly sendMail?: ((to: string, message: Message) => Promise<Result<void, string>>) | undefined;
    /** Named in those e-mails. */
    readonly platformDomain?: string;
}

interface DeletedDatabase {
    id: string;
    project_id: string;
}

const CNPG = 'postgresql.cnpg.io/v1';

/**
 * Longer than any operator pass can take (its Kubernetes calls time out
 * after 30 s): after this, no pass that still saw the row is running.
 */
export const OPERATOR_GRACE = '5 minutes';

/**
 * How long an unfinished restore may still read its source's archive:
 * longer than fetching a base backup and replaying its WAL takes for any
 * Database we run. A restore that has not finished by then has failed, and
 * no longer keeps its source from being purged.
 */
export const RESTORE_GRACE = '1 day';

/**
 * A deleted server's objects (decision 189), named by its id, which its
 * founding Database shares: those of the Cluster, and the Poolers and
 * Secrets of that Database.
 */
const runningObjects = (database: { id: string; projectId: string }): ObjectRef[] => {
    const namespace = projectNamespace(database.projectId);
    return [
        { apiVersion: CNPG, kind: 'ScheduledBackup', namespace, name: clusterName(database) },
        { apiVersion: CNPG, kind: 'Pooler', namespace, name: poolerName(database) },
        { apiVersion: CNPG, kind: 'Pooler', namespace, name: readPoolerName(database) },
        { apiVersion: CNPG, kind: 'Cluster', namespace, name: clusterName(database) },
        // The `app` user's Secrets, which the control plane wrote (decision 156); gone already for a Database from before.
        { apiVersion: 'v1', kind: 'Secret', namespace, name: databaseAppSecret(database) },
        { apiVersion: 'v1', kind: 'Secret', namespace, name: databaseAppVerifierSecret(database) },
        // And `oup_admin`'s (decision 173), in a Database that has the cleanup function.
        { apiVersion: 'v1', kind: 'Secret', namespace, name: databaseAdminSecret(database) },
    ];
};

/**
 * The objects of one Database on a server that lives on (decision 189):
 * its Poolers, its owner's Secrets and its CloudNativePG `Database`
 * resource, named by the Database's id; that resource's `delete` reclaim
 * policy makes CloudNativePG drop the Postgres database.
 */
const databaseObjects = (database: { id: string; projectId: string; founding?: boolean }): ObjectRef[] => {
    const namespace = projectNamespace(database.projectId);
    return [
        { apiVersion: CNPG, kind: 'Pooler', namespace, name: poolerName(database) },
        { apiVersion: CNPG, kind: 'Pooler', namespace, name: readPoolerName(database) },
        { apiVersion: CNPG, kind: 'Database', namespace, name: clusterName(database) },
        // The founding Database's owner is the Cluster's bootstrap owner, whose Secret CloudNativePG reads while the server
        // lives; and its primary is the Cluster's own Service. One added later has an alias of its own (decision 189).
        ...(database.founding === true
            ? []
            : [
                  { apiVersion: 'v1', kind: 'Secret', namespace, name: databaseAppSecret(database) },
                  { apiVersion: 'v1', kind: 'Secret', namespace, name: databaseAppVerifierSecret(database) },
                  { apiVersion: 'v1', kind: 'Service', namespace, name: `${clusterName(database)}-rw` },
              ]),
    ];
};

/** Removes every object, one after the other; the first error stops and is returned. */
const removeAll = async (kube: ControlPlaneKube, refs: readonly ObjectRef[]): Promise<string | undefined> => {
    for (const ref of refs) {
        const removed = await kube.remove(ref);
        if (!removed.ok) {
            return `${ref.kind} ${ref.name}: ${removed.error}`;
        }
    }
    return undefined;
};

async function removeRunningObjects(deps: CleanupDeps): Promise<void> {
    const { rows } = await deps.pool.query<DeletedDatabase & { settled: boolean }>(
        `select id, project_id, deleted_at < now() - $1::interval as settled from postgres_servers
         where deleted_at is not null and objects_removed_at is null order by deleted_at`,
        [OPERATOR_GRACE],
    );
    for (const row of rows) {
        // And the objects of every other Database on it whose own have not gone yet, with each Database resource.
        const others = await deps.pool.query<{ id: string }>(
            'select id from databases where server_id = $1 and id <> $1 and objects_removed_at is null order by created_at, id',
            [row.id],
        );
        const server = { id: row.id, projectId: row.project_id };
        const error = await removeAll(deps.kube, [
            ...runningObjects(server),
            { apiVersion: CNPG, kind: 'Database', namespace: projectNamespace(row.project_id), name: clusterName(server) },
            ...others.rows.flatMap((other) => databaseObjects({ id: other.id, projectId: row.project_id })),
        ]);
        if (error !== undefined) {
            deps.log({ msg: 'cleanup: cannot remove Database objects', database: row.id, error });
            continue;
        }
        if (row.settled) {
            await deps.pool.query('update postgres_servers set objects_removed_at = now() where id = $1', [row.id]);
            deps.log({ msg: 'cleanup: Database objects removed, backups kept', database: row.id, retention: deps.retention });
        }
    }
}

/**
 * A Database deleted from a server that lives on (decision 189): its own
 * objects go, on every pass within the grace period as a running object's
 * do, and its backups with the server's. Its roles' absence is the
 * operator's (the server's retired names).
 */
async function removeDeletedDatabases(deps: CleanupDeps): Promise<void> {
    const { rows } = await deps.pool.query<DeletedDatabase & { settled: boolean; founding: boolean }>(
        `select d.id, d.project_id, d.deleted_at < now() - $1::interval as settled, d.id = d.server_id as founding
         from databases d join postgres_servers s on s.id = d.server_id
         where d.deleted_at is not null and d.objects_removed_at is null and s.deleted_at is null
         order by d.deleted_at`,
        [OPERATOR_GRACE],
    );
    for (const row of rows) {
        const error = await removeAll(deps.kube, databaseObjects({ id: row.id, projectId: row.project_id, founding: row.founding }));
        if (error !== undefined) {
            deps.log({ msg: 'cleanup: cannot remove the objects of a deleted Database', database: row.id, error });
            continue;
        }
        if (row.settled) {
            await deps.pool.query('update databases set objects_removed_at = now() where id = $1', [row.id]);
            deps.log({ msg: 'cleanup: objects of a Database deleted from its server removed', database: row.id });
        }
    }
}

/**
 * A deleted Project's namespace, soon after the delete (decision 188): no
 * operator applies anything for a deleted Project once its rows have left
 * their passes, a restore can only target a live Project, and the backups
 * are in the bucket. Without this its Services, Jobs and database tunnel
 * ran on until the backups' retention was over.
 */
async function removeDeletedNamespaces(deps: CleanupDeps): Promise<void> {
    const { rows } = await deps.pool.query<{ id: string }>(
        `select id from projects p
         where deleted_at < now() - $1::interval and namespace_removed_at is null
           and not exists (select 1 from postgres_servers s where s.project_id = p.id and s.objects_removed_at is null)
         order by deleted_at`,
        [OPERATOR_GRACE],
    );
    for (const row of rows) {
        const error = await removeAll(deps.kube, [{ apiVersion: 'v1', kind: 'Namespace', name: projectNamespace(row.id) }]);
        if (error !== undefined) {
            deps.log({ msg: 'cleanup: cannot remove namespace', project: row.id, error });
            continue;
        }
        await deps.pool.query('update projects set namespace_removed_at = now() where id = $1', [row.id]);
        deps.log({ msg: 'cleanup: namespace of a deleted Project removed, rows kept', project: row.id });
    }
}

/** Records each live restored Database whose Cluster has a ready instance as finished. */
async function recordFinishedRestores(deps: CleanupDeps): Promise<void> {
    const { rows } = await deps.pool.query<DeletedDatabase>(
        `select id, project_id from postgres_servers
         where restore_source_id is not null and restore_finished_at is null and deleted_at is null`,
    );
    for (const row of rows) {
        const cluster = await deps.kube.readCluster(projectNamespace(row.project_id), clusterName(row));
        if (!cluster.ok) {
            deps.log({ msg: 'cleanup: cannot read a restored Cluster', database: row.id, error: cluster.error });
            continue;
        }
        if (cluster.value !== undefined && cluster.value.readyInstances > 0) {
            await deps.pool.query('update postgres_servers set restore_finished_at = now() where id = $1', [row.id]);
            deps.log({ msg: 'cleanup: restore finished', database: row.id });
        }
    }
}

/**
 * Records this cluster as the one whose folder holds a server's archive,
 * once the server has a ready instance here (decision 235): a new server's
 * first, and a server recovered from a lost cluster's folder, whose
 * recovery ends with this. Until then a recovering server's row names the
 * lost cluster, which is what makes the operator recover it.
 */
async function recordArchiveClusters(deps: CleanupDeps): Promise<void> {
    const { rows } = await deps.pool.query<DeletedDatabase & { archive_cluster_id: string | null; tier: string }>(
        `select id, project_id, archive_cluster_id, tier from postgres_servers
         where archive_cluster_id is distinct from $1 and deleted_at is null`,
        [deps.clusterId],
    );
    for (const row of rows) {
        const cluster = await deps.kube.readCluster(projectNamespace(row.project_id), clusterName(row));
        if (!cluster.ok) {
            deps.log({ msg: 'cleanup: cannot read a Cluster', database: row.id, error: cluster.error });
            continue;
        }
        if (cluster.value !== undefined && cluster.value.readyInstances > 0) {
            await deps.pool.query('update postgres_servers set archive_cluster_id = $2 where id = $1', [row.id, deps.clusterId]);
            if (row.archive_cluster_id !== null) {
                // A development server has no archive (decision 201): it was not recovered, it started empty.
                const msg = row.tier === 'development' ? 'cleanup: development server started empty after a cluster loss' : 'cleanup: server recovered from a lost cluster';
                deps.log({ msg, database: row.id, from: row.archive_cluster_id });
            }
        }
    }
}

async function purgeExpiredDatabases(deps: CleanupDeps): Promise<void> {
    const { rows } = await deps.pool.query<DeletedDatabase & { last_version: number; archive_version: number }>(
        `select id, project_id, greatest(postgres_version, failed_upgrade_version) as last_version, archive_version from postgres_servers d
         where objects_removed_at is not null and deleted_at < now() - $1::interval
           and not exists (select 1 from postgres_servers r where r.restore_source_id = d.id
                           and r.restore_finished_at is null and r.created_at > now() - $2::interval)
         order by deleted_at`,
        [deps.retention, RESTORE_GRACE],
    );
    for (const row of rows) {
        // The archive under the Cluster's name, and one for each major it was upgraded to (decision 220).
        const upgradeArchives = oldArchiveNames(row, row.last_version + 1, row.archive_version).slice(1);
        let deleted = await deps.backups.deletePrefix(backupPrefix(row.project_id, row.id));
        for (const serverName of upgradeArchives) {
            deleted = deleted.ok ? await deps.backups.deletePrefix(archivePrefix(row.project_id, serverName)) : deleted;
        }
        if (!deleted.ok) {
            deps.log({ msg: 'cleanup: cannot delete backups', database: row.id, error: deleted.error });
            continue;
        }
        const objectStore: ObjectRef = {
            apiVersion: 'barmancloud.cnpg.io/v1',
            kind: 'ObjectStore',
            namespace: projectNamespace(row.project_id),
            name: clusterName(row),
        };
        // And the one a recovery from a lost cluster's folder read (decision 235), if there was one.
        const error = await removeAll(deps.kube, [objectStore, { ...objectStore, name: `${objectStore.name}-origin` }]);
        if (error !== undefined) {
            deps.log({ msg: 'cleanup: cannot remove ObjectStore', database: row.id, error });
            continue;
        }
        // Its Databases go with it (on delete cascade).
        await deps.pool.query('delete from postgres_servers where id = $1', [row.id]);
        deps.log({ msg: 'cleanup: Database purged', database: row.id, backupObjects: deleted.value });
    }
}

async function purgeDeletedBuckets(deps: CleanupDeps): Promise<void> {
    const { rows } = await deps.pool.query<{ id: string; garage_bucket_id: string; access_key_id: string }>(
        'select id, garage_bucket_id, access_key_id from buckets where deleted_at is not null order by deleted_at',
    );
    for (const row of rows) {
        const deleted = await deps.storage.deleteBucket({ bucketId: row.garage_bucket_id, accessKeyId: row.access_key_id });
        if (!deleted.ok) {
            deps.log({ msg: 'cleanup: cannot delete Bucket from Garage', bucket: row.id, error: deleted.error });
            continue;
        }
        // A Route that slipped past the delete's check would keep the row; it serves nothing now. So would the
        // origin of a Function in a deleted Project, whose Buckets are deleted while its Functions stay.
        await deps.pool.query(
            `with routes as (delete from routes where bucket_id = $1), origins as (delete from function_origins where bucket_id = $1)
             delete from buckets where id = $1`,
            [row.id],
        );
        deps.log({ msg: 'cleanup: Bucket purged', bucket: row.id, objects: deleted.value });
    }
}

/** Buckets from before decision 165: their key becomes an owner, as a new Bucket's is. */
async function grantBucketKeyOwners(deps: CleanupDeps): Promise<void> {
    const { rows } = await deps.pool.query<{ id: string; garage_bucket_id: string; access_key_id: string }>(
        'select id, garage_bucket_id, access_key_id from buckets where not key_is_owner and deleted_at is null order by created_at',
    );
    for (const row of rows) {
        const allowed = await deps.storage.allowOwner({ bucketId: row.garage_bucket_id, accessKeyId: row.access_key_id });
        if (!allowed.ok) {
            deps.log({ msg: 'cleanup: cannot make the key an owner of its Bucket', bucket: row.id, error: allowed.error });
            continue;
        }
        await deps.pool.query('update buckets set key_is_owner = true where id = $1', [row.id]);
        deps.log({ msg: 'cleanup: Bucket key is now an owner', bucket: row.id });
    }
}

async function purgeEmptyProjects(deps: CleanupDeps): Promise<void> {
    const { rows } = await deps.pool.query<{ id: string }>(
        `select id from projects p where deleted_at is not null
         and not exists (select 1 from postgres_servers s where s.project_id = p.id)
         and not exists (select 1 from databases d where d.project_id = p.id)
         and not exists (select 1 from buckets b where b.project_id = p.id) order by deleted_at`,
    );
    for (const row of rows) {
        const error = await removeAll(deps.kube, [{ apiVersion: 'v1', kind: 'Namespace', name: projectNamespace(row.id) }]);
        if (error !== undefined) {
            deps.log({ msg: 'cleanup: cannot remove namespace', project: row.id, error });
            continue;
        }
        await deps.pool.query('delete from projects where id = $1', [row.id]);
        deps.log({ msg: 'cleanup: Project purged', project: row.id });
    }
}

/** One pass over everything that is marked deleted. A database error rejects; the runner logs it. */
export async function cleanupPass(deps: CleanupDeps): Promise<void> {
    const unconfirmed = await purgeUnconfirmed(deps.pool);
    if (unconfirmed > 0) {
        deps.log({ msg: 'cleanup: unconfirmed waitlist addresses deleted', count: unconfirmed });
    }
    const expired = await dropExpiredTokenRoles(deps.pool);
    if (expired > 0) {
        deps.log({ msg: 'cleanup: Postgres roles of expired Account tokens dropped', count: expired });
    }
    const erased = await purgeDeletedKeys(deps.pool);
    if (erased > 0) {
        deps.log({ msg: 'cleanup: Keys erased after their deletion wait', count: erased });
    }
    // The key API's records are kept 30 days (decision 169).
    await purgeOldKeyCalls(deps.pool);
    await purgeOldMail(deps.pool);
    // A component no Function names goes a day after its upload (decision 216).
    const components = await purgeUnusedComponents(deps.pool);
    if (components > 0) {
        deps.log({ msg: 'cleanup: unused Function components deleted', count: components });
    }
    await warnOfExpiringTokens(deps);
    // Answered and expired invitations go 30 days later (decision 142).
    const invitations = await deleteOldInvitations(deps.pool);
    if (invitations > 0) {
        deps.log({ msg: 'cleanup: old invitations deleted', count: invitations });
    }
    await removeRunningObjects(deps);
    await removeDeletedDatabases(deps);
    await removeDeletedNamespaces(deps);
    await recordFinishedRestores(deps);
    await recordArchiveClusters(deps);
    await upgradesPass(deps);
    await purgeExpiredDatabases(deps);
    await purgeDeletedBuckets(deps);
    await grantBucketKeyOwners(deps);
    await purgeEmptyProjects(deps);
}

/** `7d` (the DatabaseConfig's form) as a Postgres interval; undefined if malformed. */
export const retentionInterval = (retention: string): string | undefined => {
    const days = /^(\d+)d$/.exec(retention)?.[1];
    return days === undefined ? undefined : `${Number(days)} days`;
};

/**
 * E-mails the owners of each Account token that expires within 14 days,
 * once per expiry (decision 214). A token none of whose e-mails went out is
 * claimed again by the next pass. Without a mail sender nothing is claimed.
 */
export async function warnOfExpiringTokens(deps: Pick<CleanupDeps, 'pool' | 'log' | 'sendMail' | 'platformDomain'>): Promise<void> {
    const sendMail = deps.sendMail;
    if (sendMail === undefined) {
        return;
    }
    for (const token of await claimExpiringTokens(deps.pool)) {
        const message = tokenExpiryMessage(token, deps.platformDomain ?? '');
        const sent = await Promise.all(token.owners.map((owner) => sendMail(owner, message)));
        const failed = sent.filter((result) => !result.ok).length;
        if (token.owners.length > 0 && failed === token.owners.length) {
            await releaseTokenWarning(deps.pool, token);
            deps.log({ msg: 'cleanup: expiry warning not sent, tried again next pass', tokenId: token.id, accountId: token.accountId });
            continue;
        }
        deps.log({ msg: 'cleanup: owners warned of an expiring Account token', tokenId: token.id, accountId: token.accountId, owners: token.owners.length, failed });
    }
}
