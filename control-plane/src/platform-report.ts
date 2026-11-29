/**
 * The platform's own Project as its admins see it (decision 164,
 * `GET /v1/admin/platform`): its Databases and the platform's components,
 * where each pod runs and how each is. Read-only: the admins are never
 * Members of the platform Account, and nothing here changes anything.
 */
import {
    type Database,
    type DatabaseState,
    type PlatformComponent,
    type PlatformComponentState,
    type PlatformDatabase,
    type PlatformDatabaseInstance,
    type PlatformInstance,
    type Site,
    clusterName,
} from '@openupstream/sdk';
import type { DeploymentStatus, PodInfo } from './kube.js';
import type { Result } from './result.js';

/** The platform's Deployments in its Project's namespace, as `control-plane.yaml`, `madauth.yaml` and `dashboard.yaml` name them. */
export const PLATFORM_COMPONENTS = ['control-plane', 'madauth', 'dashboard'] as const;

/** A component's pods: its Deployment's selector. */
export const componentPods = (name: string): string => `app.kubernetes.io/name=${name}`;

/** A Database's Postgres pods, without CloudNativePG's job pods (initdb, join). */
export const instancePods = (database: Pick<Database, 'id'>): string => `cnpg.io/cluster=${clusterName(database)},cnpg.io/podRole=instance`;

/**
 * No Deployment: absent; none of its replicas available: down; a rollout
 * under way: deploying; every replica available: running; else degraded.
 * Like a Service's state (serviceStateOf), without the spec version: no
 * operator applies these Deployments.
 */
export const componentStateOf = (status: DeploymentStatus | undefined): PlatformComponentState => {
    if (status === undefined) {
        return 'absent';
    }
    if (status.availableReplicas === 0) {
        return 'down';
    }
    // An old pod left: the rollout's new pod is not available yet (decision 177).
    if (status.observedGeneration < status.generation || status.updatedReplicas < status.replicas || status.allReplicas > status.updatedReplicas) {
        return 'deploying';
    }
    return status.availableReplicas >= status.replicas ? 'running' : 'degraded';
};

/** Running with every container started, and not being deleted. */
export const isRunning = (pod: PodInfo): boolean =>
    pod.phase === 'Running' && pod.terminating !== true && pod.containers.length > 0 && pod.containers.every((container) => container.state === 'running');

/** A pod with its node's Site from `siteOfNode`. */
export const instanceOf = (pod: PodInfo, siteOfNode: ReadonlyMap<string, Site>): PlatformInstance => ({
    name: pod.name,
    site: pod.nodeName === undefined ? null : (siteOfNode.get(pod.nodeName) ?? null),
    running: isRunning(pod),
});

const byName = (a: { readonly name: string }, b: { readonly name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * A platform Database from its row, its state, its instance pods and the
 * Cluster's current primary (undefined when unknown): the primary first.
 * Failed over while the primary runs outside the Home site.
 */
export const platformDatabase = (
    database: Database,
    state: DatabaseState,
    pods: readonly PodInfo[],
    currentPrimary: string | undefined,
    siteOfNode: ReadonlyMap<string, Site>,
): PlatformDatabase => {
    const instances: PlatformDatabaseInstance[] = pods
        .map((pod) => ({ ...instanceOf(pod, siteOfNode), primary: pod.name === currentPrimary }))
        .sort((a, b) => (a.primary === b.primary ? byName(a, b) : a.primary ? -1 : 1));
    const primary = instances.find((instance) => instance.primary);
    return {
        id: database.id,
        name: database.name,
        homeSite: database.homeSite,
        memoryMb: database.memoryMb,
        storageGb: database.storageGb,
        state,
        failedOver: primary?.site !== undefined && primary.site !== null && primary.site !== database.homeSite,
        instances,
    };
};

/** A component from its Deployment as read (undefined: there is none) and its pods. */
export const platformComponent = (
    name: string,
    deployment: Result<DeploymentStatus | undefined, string>,
    pods: readonly PodInfo[],
    siteOfNode: ReadonlyMap<string, Site>,
): PlatformComponent => ({
    name,
    state: deployment.ok ? componentStateOf(deployment.value) : 'unknown',
    replicas: deployment.ok ? (deployment.value?.replicas ?? 0) : 0,
    availableReplicas: deployment.ok ? (deployment.value?.availableReplicas ?? 0) : 0,
    instances: pods.map((pod) => instanceOf(pod, siteOfNode)).sort(byName),
});
