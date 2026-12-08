/**
 * The reconcile step for Databases (ARCHITECTURE.md, "Operators"): brings the
 * cluster in line with the control plane's rows.
 *
 * It only creates and updates. A Database whose row is gone is not deleted
 * here: deleting a Cluster deletes its volumes, so that is an explicit step
 * of the control plane's delete, never the result of a row missing from a
 * listing.
 *
 * `planDatabases` is pure and decides everything; `reconcileDatabases` reads
 * the backup credentials and the Clusters that exist, applies the plan with
 * server-side apply and reports.
 */
import { type DatabaseRow, type Project, clusterName, readPoolerName } from '@openupstream/sdk';
import { type Kube, type KubeError, type KubeObject, type ObjectRef, refOf } from '../kube.js';
import { LABELS, MANAGED_BY, databaseAdminPolicyFor, databaseMetricsPolicyFor, projectNamespace, projectObjectsFor } from '../kubernetes.js';
import { type Result, err, ok } from '../result.js';
import {
    BACKUP_CREDENTIAL_KEYS,
    type DatabaseConfig,
    type DatabaseManifests,
    type LiveCluster,
    type RestoreError,
    archiveNameOf,
    archivesWal,
    databaseManifests,
    isDevelopment,
    isUpgrading,
    liveClusterOf,
    podsRunPlugin,
    restoredDatabaseManifests,
    serverManifests,
} from './manifests.js';
import { type TunnelSettings, tunnelObjects } from './tunnel.js';

export type { DatabaseRow };

/** Objects that must be applied one after the other, in this order. */
export type ApplyChain = readonly KubeObject[];

export interface DatabasePlan {
    /**
     * Per Project: its namespace and NetworkPolicy, the policy that lets
     * Prometheus scrape its Databases, then its backup credentials, and its
     * database tunnel once a caller has a role there. Applied first.
     */
    readonly projects: readonly ApplyChain[];
    /** Per Database: ObjectStore, Cluster, Pooler, the Pooler to its standby where it has one, ScheduledBackup. */
    readonly databases: readonly ApplyChain[];
    /** Rows that cannot run; their existing objects are left alone. */
    readonly invalid: readonly { readonly databaseId: string; readonly errors: readonly RestoreError[] }[];
    /**
     * What a development server must not have (decision 201): its
     * ScheduledBackup and the Poolers to a standby, left from a time it was
     * production. Deleted where they exist.
     */
    readonly unwanted: readonly ObjectRef[];
}

/** The platform's backup credentials, copied into a Project's namespace. */
const backupSecretFor = (project: Project, config: DatabaseConfig, data: Readonly<Record<string, string>>): KubeObject => ({
    apiVersion: 'v1',
    kind: 'Secret',
    type: 'Opaque',
    metadata: {
        name: config.backup.credentialsSecret,
        namespace: projectNamespace(project.id),
        labels: { [LABELS.projectId]: project.id, [LABELS.managedBy]: MANAGED_BY },
    },
    data,
});

const uniqueBy = <T>(items: readonly T[], key: (item: T) => string): T[] => [
    ...new Map(items.map((item) => [key(item), item])).values(),
];

/**
 * The lost cluster a server is created again from (decision 235): the one
 * its row names as holding its archive, when that is not this cluster.
 * The control plane names this cluster once the server has a ready
 * instance here, which ends the recovery like a restore. A development
 * server has no archive (decision 201) and starts empty.
 */
export const lostClusterOf = (row: DatabaseRow, config: DatabaseConfig): string | undefined => {
    const archiveCluster = row.server?.archiveClusterId;
    return archiveCluster === undefined || archiveCluster === config.backup.prefix || isDevelopment(row.server ?? {}) ? undefined : archiveCluster;
};

/**
 * A restoring Database gets the recovery bootstrap, which names the
 * source's ObjectStore. Once the control plane has recorded the restore as
 * finished, its Cluster is rendered like any other: the Barman Cloud plugin
 * stops every reconcile of a Cluster that names a missing ObjectStore
 * (failovers included, seen on the dev cluster 2026-11-10), and the source's
 * goes after its retention window. CloudNativePG reads the bootstrap only
 * when it creates the Cluster, so dropping it changes nothing else.
 */
const manifestsFor = (row: DatabaseRow, config: DatabaseConfig, live: LiveCluster | undefined): Result<DatabaseManifests, RestoreError[]> => {
    const restore = row.database.restoredFrom;
    const roles = row.roles ?? [];
    const database = { ...row.database, ...(row.server?.archiveVersion === undefined ? {} : { archiveVersion: row.server.archiveVersion }) };
    const lostCluster = lostClusterOf(row, config);
    if (lostCluster !== undefined) {
        return restoredDatabaseManifests(
            row.project,
            database,
            config,
            { database: { id: database.id, projectId: row.project.id }, clusterId: lostCluster, serverName: archiveNameOf(database) },
            roles,
            live,
            row.appCredentials === true,
            row.cleanup === true,
        );
    }
    return restore === undefined || row.restoring !== true
        ? databaseManifests(row.project, database, config, roles, live, row.appCredentials === true, row.cleanup === true)
        : restoredDatabaseManifests(
              row.project,
              database,
              config,
              { database: { id: restore.databaseId, projectId: row.project.id }, targetTime: restore.targetTime, serverName: row.server?.restoringFrom?.serverName },
              roles,
              live,
              row.appCredentials === true,
              row.cleanup === true,
          );
};

/** The objects of a server of the per-Database layout, from all its rows (`serverManifests`). */
const serverManifestsFor = (members: readonly DatabaseRow[], config: DatabaseConfig, live: LiveCluster | undefined) => {
    const head = members.find((member) => member.database.id === member.server?.id) ?? (members[0] as DatabaseRow);
    const server = head.server;
    // The source server's archive (ADR-0015 section 5), else, from a control plane before, the source Database's.
    const restore: { readonly databaseId: string; readonly targetTime?: string; readonly serverName?: string } | undefined =
        server?.restoringFrom !== undefined
            ? {
                  databaseId: server.restoringFrom.serverId,
                  ...(server.restoringFrom.targetTime === undefined ? {} : { targetTime: server.restoringFrom.targetTime }),
                  ...(server.restoringFrom.serverName === undefined ? {} : { serverName: server.restoringFrom.serverName }),
              }
            : head.database.restoredFrom;
    if (server === undefined || server.initdbName === undefined) {
        return err([{ kind: 'invalid-name' as const, field: 'database.postgresName' as const, value: '' }]);
    }
    // A server whose cluster was lost comes back from its own archive there, whatever it was restored from once.
    const lostCluster = lostClusterOf(head, config);
    return serverManifests(
        head.project,
        {
            id: server.id,
            name: server.name,
            initdbName: server.initdbName,
            retiredPostgresNames: server.retiredPostgresNames,
            ...(server.archiveVersion === undefined ? {} : { archiveVersion: server.archiveVersion }),
        },
        members.map((member) => ({ database: member.database, roles: member.roles ?? [], appCredentials: member.appCredentials === true })),
        config,
        live,
        head.cleanup === true,
        lostCluster !== undefined
            ? {
                  database: { id: server.id, projectId: head.project.id },
                  clusterId: lostCluster,
                  serverName: archiveNameOf({ id: server.id, postgresVersion: head.database.postgresVersion, ...(server.archiveVersion === undefined ? {} : { archiveVersion: server.archiveVersion }) }),
              }
            : restore === undefined || (head.restoring !== true && server.restoringFrom === undefined)
              ? undefined
              : { database: { id: restore.databaseId, projectId: head.project.id }, targetTime: restore.targetTime, serverName: restore.serverName },
    );
};

/** The Clusters that exist, by `liveClusterKey`. */
export type LiveClusters = ReadonlyMap<string, LiveCluster>;

export const liveClusterKey = (namespace: string, name: string): string => `${namespace}/${name}`;

/**
 * What to apply so the cluster runs every Database in `rows`.
 * `backupCredentials` is the `data` of the platform's backup credentials
 * Secret. Without `tunnel` no Project gets a database tunnel; the roles
 * are added to the Clusters all the same. `live` holds the Clusters that
 * exist: one keeps its `shared_buffers` through a grow (decision 152).
 */
export function planDatabases(
    rows: readonly DatabaseRow[],
    config: DatabaseConfig,
    backupCredentials: Readonly<Record<string, string>>,
    tunnel?: TunnelSettings,
    live: LiveClusters = new Map(),
): DatabasePlan {
    const liveOf = (row: DatabaseRow) => live.get(liveClusterKey(projectNamespace(row.project.id), clusterName({ id: row.server?.id ?? row.database.id })));
    // A server of the per-Database layout (decision 189) is rendered from its rows together; one from before, from its one row.
    const layoutServers = new Map<string, DatabaseRow[]>();
    for (const row of rows) {
        if (row.server?.layout === 'databases') {
            layoutServers.set(row.server.id, [...(layoutServers.get(row.server.id) ?? []), row]);
        }
    }
    const single = rows.filter((row) => row.server?.layout !== 'databases');
    const results = single.map((row) => ({ row, result: manifestsFor(row, config, liveOf(row)) }));
    const serverResults = [...layoutServers.values()].map((members) => {
        const head = members.find((member) => member.database.id === member.server?.id) ?? (members[0] as DatabaseRow);
        return { row: head, result: serverManifestsFor(members, config, liveOf(head)) };
    });
    const valid = results.flatMap(({ row, result }) => (result.ok ? [{ row, manifests: result.value }] : []));
    const validServers = serverResults.flatMap(({ row, result }) => (result.ok ? [{ row, manifests: result.value }] : []));
    const projects = uniqueBy(
        [...valid, ...validServers].map(({ row }) => row.project),
        (project) => project.id,
    );
    const tunnelHosts = new Map(rows.flatMap((row) => (row.tunnelHostname === undefined ? [] : [[row.project.id, row.tunnelHostname] as const])));
    return {
        projects: projects.map((project) => {
            const hostname = tunnelHosts.get(project.id);
            return [
                ...projectObjectsFor(project),
                databaseMetricsPolicyFor(project.id),
                databaseAdminPolicyFor(project.id),
                backupSecretFor(project, config, backupCredentials),
                ...(tunnel === undefined || hostname === undefined ? [] : tunnelObjects(project.id, hostname, tunnel)),
            ];
        }),
        databases: [
            ...valid.map(({ manifests }) => [
                manifests.objectStore,
                ...(manifests.origin === undefined ? [] : [manifests.origin]),
                manifests.cluster,
                manifests.pooler,
                ...(manifests.readPooler === undefined ? [] : [manifests.readPooler]),
                ...(manifests.scheduledBackup === undefined ? [] : [manifests.scheduledBackup]),
            ]),
            // The Cluster first, so a Database resource or Pooler never names a Cluster that is not there yet.
            ...validServers.map(({ manifests }) => [
                manifests.objectStore,
                ...(manifests.origin === undefined ? [] : [manifests.origin]),
                manifests.cluster,
                ...manifests.databases,
                ...manifests.poolers,
                ...manifests.primaryAliases,
                ...(manifests.scheduledBackup === undefined ? [] : [manifests.scheduledBackup]),
            ]),
        ],
        invalid: [...results, ...serverResults].flatMap(({ row, result }) =>
            result.ok ? [] : [{ databaseId: row.database.id, errors: result.error }],
        ),
        unwanted: rows.flatMap((row): ObjectRef[] => {
            const namespace = projectNamespace(row.project.id);
            const scheduledBackup: ObjectRef = { apiVersion: 'postgresql.cnpg.io/v1', kind: 'ScheduledBackup', namespace, name: clusterName({ id: row.server?.id ?? row.database.id }) };
            if (isDevelopment(row.server ?? {})) {
                return [scheduledBackup, { apiVersion: 'postgresql.cnpg.io/v1', kind: 'Pooler', namespace, name: readPoolerName(row.database) }];
            }
            // Removed for an upgrade and created again after it, for the new major's first base backup (decision 220).
            return isUpgrading(row.database, liveOf(row)) ? [scheduledBackup] : [];
        }),
    };
}

export interface ReconcileReport {
    readonly applied: readonly ObjectRef[];
    /** What a development server had from a time it was production (DatabasePlan.unwanted). */
    readonly removed: readonly ObjectRef[];
    readonly invalid: DatabasePlan['invalid'];
    readonly failed: readonly { readonly ref: ObjectRef; readonly error: KubeError }[];
}

export type ReconcileError =
    | { readonly kind: 'missing-backup-credentials'; readonly namespace: string; readonly name: string }
    | {
          readonly kind: 'incomplete-backup-credentials';
          readonly namespace: string;
          readonly name: string;
          readonly missingKeys: readonly string[];
      }
    | { readonly kind: 'kube'; readonly error: KubeError };

export interface ReconcileOptions {
    /** Where the platform's backup credentials Secret lives. */
    readonly backupCredentials: { readonly namespace: string; readonly name: string };
    /** Server-side dry run: the API server validates everything, nothing is stored. */
    readonly dryRun?: boolean;
    /** Where Projects' database tunnels run from (decision 126); without it, none is applied. */
    readonly tunnel?: TunnelSettings;
}

/** The Postgres names of the `Database` resources that name the Cluster. */
const databaseNamesOf = (resources: readonly KubeObject[], namespace: string, cluster: string): string[] =>
    resources.flatMap((resource) => {
        const spec = (resource as { readonly spec?: { readonly cluster?: { readonly name?: unknown }; readonly name?: unknown } }).spec;
        return resource.metadata.namespace === namespace && spec?.cluster?.name === cluster && typeof spec.name === 'string' ? [spec.name] : [];
    });

const keyOf = (ref: ObjectRef): string => `${ref.kind}/${ref.namespace ?? ''}/${ref.name}`;

/**
 * Deletes those of `unwanted` that exist: one list per kind, so a pass
 * with nothing to delete makes no DELETE calls.
 */
async function removeUnwanted(
    kube: Kube,
    unwanted: readonly ObjectRef[],
): Promise<{ removed: ObjectRef[]; failed: { ref: ObjectRef; error: KubeError }[] }> {
    const wanted = new Set(unwanted.map(keyOf));
    const removed: ObjectRef[] = [];
    const failed: { ref: ObjectRef; error: KubeError }[] = [];
    if (unwanted.length === 0) {
        return { removed, failed };
    }
    for (const kind of ['ScheduledBackup', 'Pooler']) {
        const listed = await kube.list('postgresql.cnpg.io/v1', kind, `${LABELS.managedBy}=${MANAGED_BY}`);
        if (!listed.ok) {
            failed.push({ ref: { apiVersion: 'postgresql.cnpg.io/v1', kind, name: '*' }, error: listed.error });
            continue;
        }
        for (const ref of listed.value.filter((existing) => wanted.has(keyOf(existing)))) {
            const result = await kube.remove(ref);
            if (result.ok) {
                removed.push(ref);
            } else {
                failed.push({ ref, error: result.error });
            }
        }
    }
    return { removed, failed };
}

/** One pass: read the backup credentials, plan, apply. Never throws. */
export async function reconcileDatabases(
    kube: Kube,
    rows: readonly DatabaseRow[],
    config: DatabaseConfig,
    options: ReconcileOptions,
): Promise<Result<ReconcileReport, ReconcileError>> {
    const { namespace, name } = options.backupCredentials;
    const credentials = await kube.readSecret(namespace, name);
    if (!credentials.ok) {
        return err({ kind: 'kube', error: credentials.error });
    }
    if (credentials.value === undefined) {
        return err({ kind: 'missing-backup-credentials', namespace, name });
    }
    const missingKeys = Object.values(BACKUP_CREDENTIAL_KEYS).filter((key) => !credentials.value?.[key]);
    if (missingKeys.length > 0) {
        return err({ kind: 'incomplete-backup-credentials', namespace, name, missingKeys });
    }
    // Read before planning: without it every Cluster would be given the
    // `shared_buffers` of a new one, and a grown Database would restart. So
    // when they cannot be listed, no Cluster is applied in this pass; the
    // rest (namespaces, credentials, tunnels, Poolers) is.
    const clusters = await kube.listObjects('postgresql.cnpg.io/v1', 'Cluster', `${LABELS.managedBy}=${MANAGED_BY}`);
    // A retired name's roles are dropped only once its database is (serverManifests); not knowing, they wait.
    const databaseResources = await kube.listObjects('postgresql.cnpg.io/v1', 'Database', `${LABELS.managedBy}=${MANAGED_BY}`);
    // A production Cluster without its ScheduledBackup gets one only once its pods run the plugin (LiveCluster.backupReady).
    const scheduled = await kube.list('postgresql.cnpg.io/v1', 'ScheduledBackup', `${LABELS.managedBy}=${MANAGED_BY}`);
    const hasSchedule = new Set(scheduled.ok ? scheduled.value.map((ref) => liveClusterKey(ref.namespace ?? '', ref.name)) : []);
    const backupReadyOf = async (cluster: KubeObject): Promise<boolean | undefined> => {
        const key = liveClusterKey(cluster.metadata.namespace ?? '', cluster.metadata.name);
        if (!scheduled.ok || hasSchedule.has(key)) {
            return scheduled.ok ? true : undefined;
        }
        if (!archivesWal(cluster)) {
            return false;
        }
        const pods = await kube.listObjects('v1', 'Pod', `cnpg.io/cluster=${cluster.metadata.name},cnpg.io/podRole=instance`);
        const instances = (cluster as { readonly spec?: { readonly instances?: number } }).spec?.instances ?? 1;
        return pods.ok ? podsRunPlugin(pods.value.filter((pod) => pod.metadata.namespace === cluster.metadata.namespace), instances) : undefined;
    };
    const live = new Map(
        await Promise.all(
            (clusters.ok ? clusters.value : []).map(async (cluster) => {
                const namespace = cluster.metadata.namespace ?? '';
                const backupReady = await backupReadyOf(cluster);
                return [
                    liveClusterKey(namespace, cluster.metadata.name),
                    {
                        ...liveClusterOf(cluster),
                        ...(databaseResources.ok ? { databaseNames: databaseNamesOf(databaseResources.value, namespace, cluster.metadata.name) } : {}),
                        ...(backupReady === undefined ? {} : { backupReady }),
                    },
                ] as const;
            }),
        ),
    );
    const plan = planDatabases(rows, config, credentials.value, options.tunnel, live);
    const dryRun = options.dryRun ?? false;

    // Chains run side by side, each in order: a namespace exists before its
    // Secret, an ObjectStore before its Cluster. Projects come first, so
    // every Database finds its namespace and credentials.
    const applyChain = async (chain: ApplyChain) => {
        const results: { ref: ObjectRef; result: Result<void, KubeError> }[] = [];
        for (const object of chain) {
            // A ScheduledBackup too: without the Clusters it is not known whether one upgrades (decision 221).
            const held = (object.kind === 'Cluster' || object.kind === 'ScheduledBackup') && !clusters.ok;
            results.push({ ref: refOf(object), result: held ? err(clusters.error) : await kube.apply(object, { dryRun }) });
        }
        return results;
    };
    const applyAll = async (chains: readonly ApplyChain[]) => (await Promise.all(chains.map(applyChain))).flat();
    const outcomes = [...(await applyAll(plan.projects)), ...(await applyAll(plan.databases))];
    const removal = dryRun ? { removed: [], failed: [] } : await removeUnwanted(kube, plan.unwanted);
    return ok({
        applied: outcomes.filter(({ result }) => result.ok).map(({ ref }) => ref),
        removed: removal.removed,
        invalid: plan.invalid,
        failed: [...outcomes.flatMap(({ ref, result }) => (result.ok ? [] : [{ ref, error: result.error }])), ...removal.failed],
    });
}
