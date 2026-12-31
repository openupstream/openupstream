/**
 * A Project's Services as Kubernetes objects (ARCHITECTURE.md, "Containers";
 * decision 93), as a pure function of the control plane's rows.
 *
 * Per Project with Services, in its namespace: the namespace and its
 * NetworkPolicy, then `service-egress`, which lets the customer's
 * containers reach DNS, their own namespace (their Databases' Poolers) and
 * the internet, but nothing else inside the cluster or in a private network,
 * and the nodes (`nodes`) on 80 and 443 only.
 * Per Service: a Deployment `svc-<id>` running the image pinned by digest
 * under the `gvisor` RuntimeClass, with a disk limit and a bandwidth limit
 * (decisions 121 and 122), and a Kubernetes Service of the same name, which
 * the Routes operator sends its Routes to, and one named after the Service
 * itself, at which the Project's other Services and its Jobs reach it
 * (`http://<name>:<port>`, decision 233). A Service with two or more
 * replicas also gets a PodDisruptionBudget of the same name, so draining a
 * node for maintenance stops one of its pods at a time (decision 160).
 *
 * A rollout starts a new pod before an old one stops, or with `stopFirst`
 * stops every old pod first (Kubernetes `Recreate`, decision 161).
 *
 * Two or more replicas are spread over both compute Sites; a single one
 * prefers its Site (the row's `site`) and moves to the other when that
 * one fails. A pod reads the Secrets its Service names from the Service's
 * own Kubernetes Secret and waits for it to exist (decision 170,
 * containerEnvironment); their version on the pod template rolls the
 * Service when one of them changes.
 */
import {
    PROJECT_REGISTRY_AUTH,
    SERVICE_CONTAINER,
    SERVICE_ID_LABEL,
    SPEC_VERSION_ANNOTATION,
    type ServiceRow,
    serviceEnvSecret,
    serviceObjectName,
    servicePrivateName,
    serviceSpecVersion,
} from '@openupstream/sdk';
import type { KubeObject } from '../kube.js';
import type { NodeBlocks } from '../nodes.js';
import {
    COMPONENT_LABEL,
    LABELS,
    MANAGED_BY,
    POD_BANDWIDTH_ANNOTATIONS,
    ZONE_LABEL,
    customerEgressPolicy,
    databaseEgressPolicy,
    namedBy,
    customerResources,
    containerEnvironment,
    databaseEnv,
    podIdentity,
    podServiceAccount,
    literalEnvValue,
    projectNamespace,
    projectObjectsFor,
    requireComputeSite,
} from '../kubernetes.js';

export { COMPONENT_LABEL } from '../kubernetes.js';
export const SERVICES_COMPONENT = 'services';
export const SERVICE_NAME_LABEL = 'openupstream.io/service-name';
export const SECRETS_VERSION_ANNOTATION = 'openupstream.io/secrets-version';
export const RUNTIME_CLASS = 'gvisor';
/**
 * How long a worker (a Service without a port) runs before it counts as
 * available: one that crashes at start, nearly always within this, does
 * not replace the old pods (decision 181; 10 s before).
 */
export const WORKER_MIN_READY_SECONDS = 5;
/**
 * Until a new pod first listens, it is probed every second, not every 5 s
 * as afterwards (decision 181): the first probe often comes before the
 * server listens, and the next one decided when a deploy was done.
 */
export const STARTUP_PROBE_PERIOD_SECONDS = 1;
/** How long a new pod may take to listen before the kubelet restarts it. */
export const STARTUP_TIMEOUT_SECONDS = 300;
/**
 * How long an old pod keeps serving after it leaves its Service's endpoints,
 * before it gets SIGTERM: Traefik learns of the removal a moment later and
 * would otherwise send requests to a pod that is shutting down.
 */
export const PRE_STOP_SLEEP_SECONDS = 5;
/** From deletion to SIGKILL, the preStop sleep included: what a pod has to finish its requests or work. */
export const TERMINATION_GRACE_PERIOD_SECONDS = 120;

/** The kinds this operator prunes: a PodDisruptionBudget before its Deployment, a Deployment before the Service that fronts it. */
export const PRUNED_KINDS = [
    { apiVersion: 'policy/v1', kind: 'PodDisruptionBudget' },
    { apiVersion: 'apps/v1', kind: 'Deployment' },
    { apiVersion: 'v1', kind: 'Service' },
    // After the Deployment whose pods run as it (decision 168).
    { apiVersion: 'v1', kind: 'ServiceAccount' },
    { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy' },
] as const;

const labels = (projectId: string) => ({
    [LABELS.projectId]: projectId,
    [LABELS.managedBy]: MANAGED_BY,
    [COMPONENT_LABEL]: SERVICES_COMPONENT,
});

/** A single replica prefers its Site; more are spread over both compute Sites. */
const placement = (row: ServiceRow, podLabels: Record<string, string>) =>
    row.service.replicas === 1
        ? {
              affinity: {
                  nodeAffinity: {
                      requiredDuringSchedulingIgnoredDuringExecution: requireComputeSite(),
                      preferredDuringSchedulingIgnoredDuringExecution: [
                          { weight: 100, preference: { matchExpressions: [{ key: ZONE_LABEL, operator: 'In', values: [row.site] }] } },
                      ],
                  },
              },
          }
        : {
              affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: requireComputeSite() } },
              // As for CoreDNS and CloudNativePG's operator (decision 46): a hard spread that leaves out a dark Site's
              // tainted node, so its replicas are replaced in the other Site, and counts only the current rollout's pods.
              topologySpreadConstraints: [
                  {
                      maxSkew: 1,
                      topologyKey: ZONE_LABEL,
                      whenUnsatisfiable: 'DoNotSchedule',
                      nodeTaintsPolicy: 'Honor',
                      labelSelector: { matchLabels: { [SERVICE_ID_LABEL]: podLabels[SERVICE_ID_LABEL] } },
                      matchLabelKeys: ['pod-template-hash'],
                  },
              ],
          };

const deployment = (row: ServiceRow): KubeObject => {
    const { project, service } = row;
    // With a grant on a Key or a Mail domain the pods can tell those APIs which Service they are (decisions 168 and 262).
    const identity = podIdentity(serviceObjectName(service), row);
    const environment = containerEnvironment(row, serviceEnvSecret(service), [
        ...(row.databases.length === 0 ? [] : databaseEnv(row.project.id, row.databases)),
        ...(identity?.env ?? []),
    ]);
    const podLabels = { ...labels(project.id), [SERVICE_ID_LABEL]: service.id, [SERVICE_NAME_LABEL]: service.name };
    return {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: {
            name: serviceObjectName(service),
            namespace: projectNamespace(project.id),
            labels: podLabels,
            // What the control plane compares with the row to tell whether this change is applied yet.
            annotations: { [SPEC_VERSION_ANNOTATION]: serviceSpecVersion(row) },
        },
        spec: {
            replicas: service.replicas,
            selector: { matchLabels: { [SERVICE_ID_LABEL]: service.id } },
            // overlap: a new version starts before an old one stops, so a single replica is never down for a rollout.
            // All new pods start at once (decision 230), so a deploy takes as long with ten replicas as with one.
            // stopFirst (decision 161): every old pod is gone before a new one starts, for an app that must not run twice.
            strategy: service.rollout === 'stopFirst' ? { type: 'Recreate' } : { type: 'RollingUpdate', rollingUpdate: { maxSurge: '100%', maxUnavailable: 0 } },
            // Nothing probes a worker: it must run for 5 s before it replaces an old pod, so one that crashes at start does not.
            ...(service.port === null ? { minReadySeconds: WORKER_MIN_READY_SECONDS } : {}),
            template: {
                // The version of the values its pods read: those of the Secrets it names.
                metadata: { labels: podLabels, annotations: { [SECRETS_VERSION_ANNOTATION]: row.envVersion, ...POD_BANDWIDTH_ANNOTATIONS } },
                spec: {
                    terminationGracePeriodSeconds: TERMINATION_GRACE_PERIOD_SECONDS,
                    runtimeClassName: RUNTIME_CLASS,
                    automountServiceAccountToken: false,
                    enableServiceLinks: false,
                    imagePullSecrets: [{ name: PROJECT_REGISTRY_AUTH }],
                    ...identity?.pod,
                    ...placement(row, podLabels),
                    containers: [
                        {
                            name: SERVICE_CONTAINER,
                            image: row.pinnedImage,
                            // Instead of the image's entrypoint and command (decision 239), as typed: Kubernetes expands `$(NAME)` and `$$` here too.
                            ...(service.command === undefined ? {} : { command: service.command.map(literalEnvValue) }),
                            ...(service.args === undefined ? {} : { args: service.args.map(literalEnvValue) }),
                            // A worker has no port: nothing probes it (minReadySeconds below stands in).
                            ...(service.port === null ? {} : { ports: [{ name: 'http', containerPort: service.port, protocol: 'TCP' }] }),
                            ...environment,
                            ...identity?.container,
                            // CPU and memory are reserved and billed as configured; CPU may burst to twice that into idle cores (decision 192).
                            resources: customerResources(service, row.memoryRequestMb),
                            ...(service.port === null
                                ? {}
                                : {
                                      startupProbe: {
                                          tcpSocket: { port: 'http' },
                                          periodSeconds: STARTUP_PROBE_PERIOD_SECONDS,
                                          failureThreshold: STARTUP_TIMEOUT_SECONDS / STARTUP_PROBE_PERIOD_SECONDS,
                                      },
                                      readinessProbe: { tcpSocket: { port: 'http' }, periodSeconds: 5 },
                                  }),
                            // The kubelet sleeps, not the image: works in distroless images and under gVisor. A worker gets no Route traffic to wait out.
                            ...(service.port === null ? {} : { lifecycle: { preStop: { sleep: { seconds: PRE_STOP_SLEEP_SECONDS } } } }),
                            securityContext: { allowPrivilegeEscalation: false },
                        },
                    ],
                },
            },
        },
    };
};

/** `svc-<id>`, which Routes go to, and under the Service's own name its private address inside the Project (decision 233). */
const kubernetesService = (row: ServiceRow, port: number, name: string): KubeObject => ({
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
        name,
        namespace: projectNamespace(row.project.id),
        labels: { ...labels(row.project.id), [SERVICE_ID_LABEL]: row.service.id },
    },
    spec: {
        selector: { [SERVICE_ID_LABEL]: row.service.id },
        ports: [{ name: 'http', port, targetPort: 'http', protocol: 'TCP' }],
    },
});

/** None for a worker; else `svc-<id>` and, unless the platform uses the Service's name itself, one of that name. */
const kubernetesServices = (row: ServiceRow): KubeObject[] => {
    const { port } = row.service;
    if (port === null) {
        return [];
    }
    const privateName = servicePrivateName({ name: row.service.name, port, projectId: row.project.id });
    return [serviceObjectName(row.service), ...(privateName === undefined ? [] : [privateName])].map((name) => kubernetesService(row, port, name));
};

/**
 * Lets a drain evict one pod of a Service with two or more replicas at a
 * time, the next only once the replacement is ready. A pod that is not
 * ready (a crash loop) may always be evicted, so a customer's broken
 * Service never blocks a node's maintenance. A single replica gets none:
 * there is nothing to keep running while it moves.
 */
const disruptionBudget = (row: ServiceRow): KubeObject => ({
    apiVersion: 'policy/v1',
    kind: 'PodDisruptionBudget',
    metadata: {
        name: serviceObjectName(row.service),
        namespace: projectNamespace(row.project.id),
        labels: { ...labels(row.project.id), [SERVICE_ID_LABEL]: row.service.id },
    },
    spec: {
        maxUnavailable: 1,
        selector: { matchLabels: { [SERVICE_ID_LABEL]: row.service.id } },
        unhealthyPodEvictionPolicy: 'AlwaysAllow',
    },
});

/**
 * Applied in this order, per Project: its namespace, NetworkPolicies (one
 * per Database its Services name, then `service-egress`), then
 * each Service's ServiceAccount when it has a grant on a Key, its
 * Deployment, its PodDisruptionBudget when it has two or more replicas and,
 * when it has a port, its Kubernetes Services (`svc-<id>` and its private name).
 */
export function planServices(rows: readonly ServiceRow[], nodes: NodeBlocks): KubeObject[] {
    const projects = [...new Map(rows.map((row) => [row.project.id, row.project])).values()];
    return [
        ...projects.flatMap((project) => [
            ...projectObjectsFor(project),
            // Before the policy that leaves the Databases' pods out, so no pod is ever without the Database it names.
            ...namedBy(rows.filter((row) => row.project.id === project.id).map((row) => ({ id: row.service.id, databases: row.databases }))).map((database) =>
                databaseEgressPolicy(project.id, `service-database-${database.id}`, SERVICES_COMPONENT, labels(project.id), database, SERVICE_ID_LABEL, database.ids),
            ),
            customerEgressPolicy(project.id, 'service-egress', SERVICES_COMPONENT, labels(project.id), nodes),
        ]),
        ...rows.flatMap((row) => [
            ...(row.keyAccess === true || row.mailAccess === true ? [podServiceAccount(row.project.id, serviceObjectName(row.service), { ...labels(row.project.id), [SERVICE_ID_LABEL]: row.service.id })] : []),
            deployment(row),
            ...(row.service.replicas < 2 ? [] : [disruptionBudget(row)]),
            ...kubernetesServices(row),
        ]),
    ];
}
