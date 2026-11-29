/**
 * The platform Project's Databases, created again under their own ids from
 * the archive of a lost cluster (docs/runbooks/recover-control-plane.md).
 *
 * A restore through the API makes a Database with a new id
 * (`restoredDatabaseManifests`). The platform's Databases have fixed ids
 * that the control plane's manifest names, so here the Cluster keeps its id
 * and reads another archive: the same Database's folder under the lost
 * cluster's id, through a second ObjectStore. Its own ObjectStore, under
 * this cluster's id, is where it archives from then on.
 */
import type { Database, Project } from '@openupstream/sdk';
import { type Result, err, ok } from '../result.js';
import {
    BARMAN_CLOUD_PLUGIN,
    type DatabaseConfig,
    type DatabaseManifestError,
    type DatabaseManifests,
    type ObjectStoreManifest,
    databaseManifests,
} from './manifests.js';

export interface PlatformRecovery {
    /** The lost cluster's id: its folder in the backup bucket. */
    readonly fromClusterId: string;
    /** RFC 3339 with a zone; undefined: the latest point the archive reaches. */
    readonly targetTime?: string | undefined;
}

export type PlatformRecoveryError =
    | DatabaseManifestError
    | { readonly kind: 'invalid-cluster-id'; readonly value: string }
    | { readonly kind: 'recover-from-own-archive'; readonly clusterId: string }
    | { readonly kind: 'invalid-target-time'; readonly value: string };

export interface PlatformRecoveryManifests extends DatabaseManifests {
    /** The lost cluster's archive of this Database, only read. */
    readonly origin: ObjectStoreManifest;
}

const CLUSTER_ID = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
/** Date-time with an explicit offset; Postgres would read a bare time as server-local. */
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const ORIGIN = 'origin';

/** The name of the ObjectStore that reads the lost cluster's archive of a Database. */
export const originStoreName = (clusterName: string): string => `${clusterName}-origin`;

export function platformRecoveryManifests(
    project: Project,
    database: Database,
    config: DatabaseConfig,
    recovery: PlatformRecovery,
): Result<PlatformRecoveryManifests, PlatformRecoveryError[]> {
    const checks: [boolean, PlatformRecoveryError][] = [
        [CLUSTER_ID.test(recovery.fromClusterId), { kind: 'invalid-cluster-id', value: recovery.fromClusterId }],
        // Barman refuses to archive into a folder that is not empty, and the old one must stay as it is.
        [recovery.fromClusterId !== config.backup.prefix, { kind: 'recover-from-own-archive', clusterId: recovery.fromClusterId }],
        [
            recovery.targetTime === undefined || (RFC3339.test(recovery.targetTime) && !Number.isNaN(Date.parse(recovery.targetTime))),
            { kind: 'invalid-target-time', value: recovery.targetTime ?? '' },
        ],
    ];
    const problems = checks.filter(([valid]) => !valid).map(([, error]) => error);
    const result = databaseManifests(project, database, config);
    if (!result.ok || problems.length > 0) {
        return err([...(result.ok ? [] : result.error), ...problems]);
    }
    const { cluster, objectStore } = result.value;
    const name = cluster.metadata.name;
    const origin: ObjectStoreManifest = {
        ...objectStore,
        metadata: { ...objectStore.metadata, name: originStoreName(name) },
        spec: {
            ...objectStore.spec,
            configuration: {
                ...objectStore.spec.configuration,
                destinationPath: `s3://${config.backup.bucket}/${recovery.fromClusterId}/${objectStore.metadata.namespace}`,
            },
        },
    };
    return ok({
        ...result.value,
        origin,
        cluster: {
            ...cluster,
            spec: {
                ...cluster.spec,
                bootstrap: {
                    recovery: {
                        source: ORIGIN,
                        ...(recovery.targetTime === undefined ? {} : { recoveryTarget: { targetTime: recovery.targetTime } }),
                    },
                },
                externalClusters: [
                    {
                        name: ORIGIN,
                        // The archive's server name is the Cluster's own: the id did not change.
                        plugin: { name: BARMAN_CLOUD_PLUGIN, parameters: { barmanObjectName: origin.metadata.name, serverName: name } },
                    },
                ],
            },
        },
    });
}
