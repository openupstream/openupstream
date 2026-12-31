/**
 * What every operator shares about the cluster: how Sites and Projects appear
 * in Kubernetes, and the shape of a manifest.
 */
import {
    COMPUTE_SITE_LABEL,
    CONTROL_PLANE_NAME,
    DEFAULT_SITE_LABEL,
    KEYS_AUDIENCE,
    KEYS_PORT,
    KEYS_TOKEN_DIRECTORY,
    KEYS_TOKEN_FILE,
    KEYS_TOKEN_FILE_ENV,
    KEYS_TOKEN_SECONDS,
    KEYS_URL_ENV,
    MAIL_AUDIENCE,
    MAIL_PORT,
    MAIL_TOKEN_FILE,
    MAIL_TOKEN_FILE_ENV,
    MAIL_URL_ENV,
    mailUrl,
    DEFAULT_CPU_BURST,
    PLATFORM,
    QUORUM_ONLY_TAINT as QUORUM_ONLY_TAINT_KEY,
    ZONE_LABEL,
    type CpuBurst,
    type DatabaseConnection,
    type Id,
    type Project,
    type RowDatabase,
    clusterName,
    poolerName,
    readPoolerName,
    databaseAppSecret,
    databaseEnvSuffix,
    databaseRoleSecret,
    databaseConnection,
    databaseReadConnection,
    keysUrl,
    projectNamespace as namespaceOf,
} from '@openupstream/sdk';
import type { NodeBlocks } from './nodes.js';

/** Each Site is one zone; every node carries its Site's id in this label (ADR-0007). */
export { COMPUTE_SITE_LABEL, ZONE_LABEL };

/**
 * Carried by the nodes of every Site that is not a compute Site, so that
 * only what tolerates it (etcd, Garage, Loki) runs there. Customer facing
 * workloads never tolerate it.
 */
export const QUORUM_ONLY_TAINT = { key: QUORUM_ONLY_TAINT_KEY, value: 'true', effect: 'NoSchedule' } as const;

export const LABELS = {
    projectId: 'openupstream.io/project-id',
    projectName: 'openupstream.io/project-name',
    databaseId: 'openupstream.io/database-id',
    databaseName: 'openupstream.io/database-name',
    managedBy: 'app.kubernetes.io/managed-by',
} as const;

export const MANAGED_BY = 'openupstream-operators';

/**
 * A Project's namespace. Every operator that needs it applies exactly this
 * object: they share one field manager, so a label one of them left out
 * would be removed by its apply.
 */
export const namespaceFor = (project: Pick<Project, 'id' | 'name'>) => ({
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: {
        name: namespaceOf(project.id),
        labels: {
            [LABELS.projectId]: project.id,
            [LABELS.projectName]: project.name,
            [LABELS.managedBy]: MANAGED_BY,
        },
    },
});

/**
 * The namespaces from which a Project's pods accept connections, besides
 * their own: Traefik, which serves the Project's Routes, and CloudNativePG's
 * operator, which asks each Database instance for its status. These are the
 * namespaces infra/dev-cluster installs them into (ingress.sh,
 * operators.sh); moving either one means changing this list first, or the
 * Projects stop being served.
 */
export const INGRESS_FROM_NAMESPACES = ['traefik', 'cnpg-system'] as const;

/**
 * Where Prometheus runs (infra/monitoring), and the label of its pods there:
 * the only peer databaseMetricsPolicyFor admits.
 */
export const MONITORING_NAMESPACE = 'monitoring';
export const PROMETHEUS_POD_LABELS = { 'app.kubernetes.io/name': 'prometheus' } as const;

/**
 * The metrics ports of a Database's pods, as CloudNativePG serves them: the
 * Postgres instances' exporter and the Poolers' PgBouncer exporter.
 */
export const DATABASE_METRICS_PORTS = [9187, 9127] as const;

/**
 * Default deny for a Project's namespace (ARCHITECTURE.md, "Project
 * isolation"): its pods accept connections only from each other and from
 * INGRESS_FROM_NAMESPACES, so Projects reach each other only through public
 * Routes, also within one Account. Egress is not restricted here.
 */
export const networkPolicyFor = (projectId: Id) => ({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
        name: 'project-isolation',
        namespace: namespaceOf(projectId),
        labels: { [LABELS.projectId]: projectId, [LABELS.managedBy]: MANAGED_BY },
    },
    spec: {
        podSelector: {},
        policyTypes: ['Ingress'],
        ingress: [
            { from: [{ podSelector: {} }] },
            ...INGRESS_FROM_NAMESPACES.map((name) => ({
                from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': name } } }],
            })),
        ],
    },
});

/**
 * Lets Prometheus scrape a Project's Databases (decision 106): only
 * CloudNativePG's pods (instances and Poolers, which carry `cnpg.io/cluster`),
 * only from Prometheus's pods, only on DATABASE_METRICS_PORTS. Policies add
 * up, so these pods keep what project-isolation allows. Applied by the
 * Databases operator, the only one that runs such pods.
 */
export const databaseMetricsPolicyFor = (projectId: Id) => ({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
        name: 'database-metrics',
        namespace: namespaceOf(projectId),
        labels: { [LABELS.projectId]: projectId, [LABELS.managedBy]: MANAGED_BY },
    },
    spec: {
        podSelector: { matchExpressions: [{ key: 'cnpg.io/cluster', operator: 'Exists' }] },
        policyTypes: ['Ingress'],
        ingress: [
            {
                from: [
                    {
                        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': MONITORING_NAMESPACE } },
                        podSelector: { matchLabels: PROMETHEUS_POD_LABELS },
                    },
                ],
                ports: DATABASE_METRICS_PORTS.map((port) => ({ protocol: 'TCP', port })),
            },
        ],
    },
});

/**
 * A container's environment as its definition names it (decision 170):
 * `envFrom` the definition's own Kubernetes Secret when it names a Secret
 * (the control plane writes it, and the pod waits for it), and its
 * Variables in `env`, before `platform`, the entries the platform sets.
 * Kubernetes takes each name in `env` once, so a Variable of a name the
 * platform sets for this pod is left out: the platform's value wins, as it
 * does over a Secret, since `env` goes before `envFrom`.
 */
/**
 * A value as Kubernetes takes it literally in `env`: there `$(NAME)` is
 * replaced by another variable's value and `$$` stands for `$`, so every
 * `$` is doubled and the container gets the value as it was given.
 */
export const literalEnvValue = (value: string): string => value.replaceAll('$', () => '$$');

export const containerEnvironment = (
    definition: { readonly secrets: readonly string[]; readonly variables: Readonly<Record<string, string>> },
    ownSecret: string,
    platform: readonly EnvVar[],
): { envFrom?: { secretRef: { name: string } }[]; env?: EnvVar[] } => {
    const taken = new Set(platform.map((entry) => entry.name));
    const variables = Object.entries(definition.variables)
        .filter(([name]) => !taken.has(name))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, value]) => ({ name, value: literalEnvValue(value) }));
    const env = [...variables, ...platform];
    const source = definition.secrets.length > 0 ? ownSecret : undefined;
    return { ...(source === undefined ? {} : { envFrom: [{ secretRef: { name: source } }] }), ...(env.length === 0 ? {} : { env }) };
};

/** The volume that holds a pod's tokens for the key API and the mail API. */
const TOKEN_VOLUME = 'openupstream-token';

/**
 * What the pods of a Service or Job with a grant on a Key or a Mail domain
 * get (decisions 168 and 260): a ServiceAccount of their own, bound to no
 * role, and a token for each API they have a grant for, that the kubelet
 * renews and only that API accepts. `automountServiceAccountToken` stays
 * false on the pod, so it still holds no token the Kubernetes API accepts.
 * Undefined without a grant.
 *
 * The pod names its ServiceAccount in both fields Kubernetes has for it.
 * The API server fills the deprecated `serviceAccount` from the other one,
 * and fills `serviceAccountName` back from it when only that one is taken
 * away: a pod template that merely stopped naming its ServiceAccount would
 * keep it, and its pods could not start once the ServiceAccount is pruned
 * (seen on the Incus dev cluster, 2026-11-28). Applying both lets the
 * apply that withdraws the identity remove both.
 */
export const podIdentity = (serviceAccount: string, row: { readonly keyAccess?: boolean; readonly mailAccess?: boolean }) => {
    const apis = [
        ...(row.keyAccess === true ? [{ audience: KEYS_AUDIENCE, file: KEYS_TOKEN_FILE, urlEnv: KEYS_URL_ENV, url: keysUrl(), fileEnv: KEYS_TOKEN_FILE_ENV }] : []),
        ...(row.mailAccess === true ? [{ audience: MAIL_AUDIENCE, file: MAIL_TOKEN_FILE, urlEnv: MAIL_URL_ENV, url: mailUrl(), fileEnv: MAIL_TOKEN_FILE_ENV }] : []),
    ];
    return apis.length === 0
        ? undefined
        : {
              pod: {
                  serviceAccountName: serviceAccount,
                  serviceAccount,
                  volumes: [
                      {
                          name: TOKEN_VOLUME,
                          projected: { sources: apis.map(({ audience, file }) => ({ serviceAccountToken: { audience, expirationSeconds: KEYS_TOKEN_SECONDS, path: file } })) },
                      },
                  ],
              },
              container: { volumeMounts: [{ name: TOKEN_VOLUME, mountPath: KEYS_TOKEN_DIRECTORY, readOnly: true }] },
              env: apis.flatMap(({ urlEnv, url, fileEnv, file }) => [
                  { name: urlEnv, value: url },
                  { name: fileEnv, value: `${KEYS_TOKEN_DIRECTORY}/${file}` },
              ]),
          };
};

/** The ServiceAccount such pods run as: it has no role, and only names the Service or Job to those APIs. */
export const podServiceAccount = (projectId: Id, name: string, labels: Readonly<Record<string, string>>) => ({
    apiVersion: 'v1',
    kind: 'ServiceAccount',
    metadata: { name, namespace: namespaceOf(projectId), labels: { ...labels } },
    automountServiceAccountToken: false,
});

/**
 * What every operator applies for a Project before anything goes into its
 * namespace, in this order: the namespace, then its NetworkPolicy, so no pod
 * of the Project ever runs unisolated.
 */
export const projectObjectsFor = (project: Pick<Project, 'id' | 'name'>) => [
    namespaceFor(project),
    networkPolicyFor(project.id),
];

/** The fields of Kubernetes object metadata the operators set. */
export interface ObjectMeta {
    name: string;
    namespace: string;
    labels: Record<string, string>;
    annotations?: Record<string, string>;
}

/**
 * A generated CRD type with a fixed apiVersion and kind and real metadata
 * (CRD schemas leave metadata untyped). Status belongs to the controller.
 */
export type Manifest<T, ApiVersion extends string, Kind extends string> = Omit<
    T,
    'apiVersion' | 'kind' | 'metadata' | 'status'
> & {
    apiVersion: ApiVersion;
    kind: Kind;
    metadata: ObjectMeta;
};

export { DNS_LABEL, UUID } from '@openupstream/sdk';

// Named by id; the control plane needs the same names, so they live in the sdk.
export { projectNamespace } from '@openupstream/sdk';

/**
 * The default Site the nodes' labels name: the zone of a node labelled both
 * compute and default, the first by id if they disagree; undefined when no
 * node is labelled so (the install labels exactly one Site).
 */
export const defaultSiteOf = (nodes: readonly { readonly labels?: Readonly<Record<string, string>> }[]): string | undefined =>
    nodes
        .flatMap((node) =>
            node.labels?.[COMPUTE_SITE_LABEL] === 'true' && node.labels[DEFAULT_SITE_LABEL] === 'true' && node.labels[ZONE_LABEL] ? [node.labels[ZONE_LABEL]] : [],
        )
        .sort()[0];

/** Restricts pods to the compute Sites' nodes (their label, ADR-0007), whatever they tolerate. */
export const requireComputeSite = () => ({
    nodeSelectorTerms: [{ matchExpressions: [{ key: COMPUTE_SITE_LABEL, operator: 'In', values: ['true'] }] }],
});

/**
 * What a customer's pod may write to its container's filesystem and logs
 * (decision 121): the kubelet evicts a pod above it, so one cannot fill a
 * node's disk and have other customers' pods evicted. Under gVisor the
 * writes land in a file in the container's root on the host, which the
 * kubelet counts.
 */
export const POD_DISK_LIMIT = '2Gi';
/**
 * What the scheduler counts of that against a node's disk. Kubernetes
 * would take the limit as the request when none is given, and the node's
 * system disk would then cap its pods at its size / 2 GiB.
 */
export const POD_DISK_REQUEST = '100Mi';

/**
 * A customer container's requests and limits (decisions 93, 192, 193, 195
 * and 198): the configured CPU and memory are billed as configured, the CPU
 * is reserved, memory is the limit and reserved in full unless a smaller
 * request is given (a Service's measured one), and the disk is limited.
 *
 * The CPU limit is the configured CPU times its CPU burst (1, 2 or 4): the
 * container is guaranteed its configured CPU when the node is busy and uses
 * idle cores up to the limit. The cap keeps a runaway loop's reach on a
 * node bounded, and gVisor shows the container its limit as its CPU count
 * (rounded up), so runtimes size their thread pools to it. A row without
 * one (a control plane from before decision 198) bursts 2×, as before.
 */
export const customerResources = (
    size: { readonly cpuMillicores: number; readonly memoryMb: number; readonly cpuBurst?: CpuBurst },
    memoryRequestMb?: number,
) => ({
    // A Service's memory request follows its measured use (decision 193): below the limit once the sizing pass lowered it.
    requests: { cpu: `${size.cpuMillicores}m`, memory: `${Math.min(memoryRequestMb ?? size.memoryMb, size.memoryMb)}Mi`, 'ephemeral-storage': POD_DISK_REQUEST },
    limits: { cpu: `${size.cpuMillicores * (size.cpuBurst ?? DEFAULT_CPU_BURST)}m`, memory: `${size.memoryMb}Mi`, 'ephemeral-storage': POD_DISK_LIMIT },
});

/**
 * The most a customer's pod sends and receives, in Mbit/s (decision 122).
 * k3s's CNI (the `bandwidth` plugin) shapes the pod's interface on the node
 * to it when the pod starts; the bandwidth agent lowers it while the node's
 * uplink is nearly full.
 */
export const POD_BANDWIDTH_MBIT = 300;
/** The pod annotations the CNI reads the limit from, in bits per second. */
export const POD_BANDWIDTH_ANNOTATIONS = {
    'kubernetes.io/ingress-bandwidth': `${POD_BANDWIDTH_MBIT}M`,
    'kubernetes.io/egress-bandwidth': `${POD_BANDWIDTH_MBIT}M`,
} as const;

/** Which operator's objects, and which kind of customer pod, an object is: `services`, `jobs`, `routes`. */
export const COMPONENT_LABEL = 'openupstream.io/component';

/**
 * Where a customer's container may not connect: loopback, private, shared,
 * link-local, multicast and reserved ranges, which hold the cluster's pod
 * and service networks, the nodes' private addresses and cloud metadata
 * endpoints. The same ranges the control plane refuses to reach a registry
 * at (control-plane/src/registry.ts).
 */
export const EGRESS_EXCEPT_V4 = [
    '0.0.0.0/8',
    '10.0.0.0/8',
    '100.64.0.0/10',
    '127.0.0.0/8',
    '169.254.0.0/16',
    '172.16.0.0/12',
    '192.0.0.0/24',
    '192.168.0.0/16',
    '198.18.0.0/15',
    '224.0.0.0/4',
    '240.0.0.0/4',
];
export const EGRESS_EXCEPT_V6 = ['::/127', 'fc00::/7', 'fe80::/10', 'ff00::/8', '64:ff9b::/96'];

/** The ports a customer's container may reach on a node: Traefik's hostPorts, for a Bucket or Route at its public hostname. */
export const NODE_EGRESS_PORTS = [80, 443] as const;

/**
 * Traefik's pods and the ports they listen on behind the nodes' hostPorts
 * 80 and 443, as set in infra/ingress/traefik-values.yaml: change them
 * together.
 */
export const INGRESS_NAMESPACE = 'traefik';
export const INGRESS_POD_LABELS = { 'app.kubernetes.io/name': 'traefik' } as const;
export const INGRESS_POD_PORTS = [8000, 8443] as const;

/**
 * Lets the control plane's pods connect to a Project's Databases, on
 * Postgres's port only: it logs in there as `oup_admin`, to take away the
 * grants of a deleted Service's or Job's role (decision 173). Policies add
 * up, so the Databases' pods keep what project-isolation allows. Applied by
 * the Databases operator.
 */
export const databaseAdminPolicyFor = (projectId: Id) => ({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
        name: 'database-admin',
        namespace: namespaceOf(projectId),
        labels: { [LABELS.projectId]: projectId, [LABELS.managedBy]: MANAGED_BY },
    },
    spec: {
        podSelector: { matchExpressions: [{ key: DATABASE_POD_LABEL, operator: 'Exists' }] },
        policyTypes: ['Ingress'],
        ingress: [
            {
                from: [
                    {
                        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': namespaceOf(PLATFORM.project.id) } },
                        podSelector: { matchLabels: { 'app.kubernetes.io/name': CONTROL_PLANE_NAME } },
                    },
                ],
                ports: [{ protocol: 'TCP', port: POSTGRES_PORT }],
            },
        ],
    },
});

/** CloudNativePG puts its Cluster's name on a Database's pods, its instances and both Poolers. */
export const DATABASE_POD_LABEL = 'cnpg.io/cluster';
/** CloudNativePG's label of an instance (`instance`) or a PgBouncer (`pooler`). */
export const POD_ROLE_LABEL = 'cnpg.io/podRole';
/** CloudNativePG's label naming a PgBouncer's Pooler. */
export const POOLER_NAME_LABEL = 'cnpg.io/poolerName';
/** Where Postgres and PgBouncer listen. */
const POSTGRES_PORT = 5432;

/**
 * Lets the pods of the definitions that name a Database connect to it, and
 * no other of the customer's containers (decision 173): the egress policy
 * of their kind leaves the Databases' pods out, and this one adds the
 * Database's own, on Postgres's port, for the pods whose `idLabel` is one
 * of `ids`. The pods are chosen by the id they carry anyway, so a change
 * of the list takes effect without a rollout, and at an update no pod is
 * without the Database it reaches. One policy per Database and kind
 * (`component`), by the operator of that kind.
 */
export const databaseEgressPolicy = (
    projectId: Id,
    name: string,
    component: string,
    labels: Readonly<Record<string, string>>,
    database: { readonly id: Id; readonly serverId?: Id },
    idLabel: string,
    ids: readonly Id[],
) => ({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name, namespace: namespaceOf(projectId), labels },
    spec: {
        podSelector: { matchLabels: { [COMPONENT_LABEL]: component }, matchExpressions: [{ key: idLabel, operator: 'In', values: [...ids].sort() }] },
        policyTypes: ['Egress'],
        // Its server's instances, for a direct connection, and its own Poolers (decision 189): not another Database's
        // on the same server. For a Database alone on its server that is every pod of the Cluster, as before.
        egress: [
            {
                to: [
                    { podSelector: { matchLabels: { [DATABASE_POD_LABEL]: clusterName({ id: database.serverId ?? database.id }), [POD_ROLE_LABEL]: 'instance' } } },
                    { podSelector: { matchExpressions: [{ key: POOLER_NAME_LABEL, operator: 'In', values: [poolerName(database), readPoolerName(database)] }] } },
                ],
                ports: [{ port: POSTGRES_PORT, protocol: 'TCP' }],
            },
        ],
    },
});

/**
 * The Databases the definitions of one Project name, each with the ids of
 * those that name it, in the order they first appear.
 */
export const namedBy = (
    definitions: readonly { readonly id: Id; readonly databases: readonly { readonly id: Id; readonly serverId?: Id }[] }[],
): { readonly id: Id; readonly serverId: Id; readonly ids: Id[] }[] => {
    const byDatabase = new Map<Id, { serverId: Id; ids: Id[] }>();
    for (const definition of definitions) {
        for (const database of definition.databases) {
            const known = byDatabase.get(database.id);
            byDatabase.set(database.id, { serverId: database.serverId ?? database.id, ids: [...(known?.ids ?? []), definition.id] });
        }
    }
    return [...byDatabase].map(([id, { serverId, ids }]) => ({ id, serverId, ids }));
};

/**
 * Where the customer's containers of one kind (`component`, a Service's or
 * a Job's) may connect: DNS, their own namespace but for its Databases'
 * pods (those only the definitions that name a Database reach, through
 * databaseEgressPolicy, decision 173) and the internet, but nothing else
 * inside the cluster or in a private network (decision 93). The internet includes the platform's own public
 * hostnames (a Bucket's endpoint, a Project's Routes): through the node a
 * pod runs on, the hostPort rewrites such a connection to Traefik's pod
 * address before the policy sees it, so Traefik's pods are allowed by
 * selector, on their two ports only (decision 104). The internet leaves
 * out the nodes' own addresses, where the Kubernetes API, kubelet and etcd
 * listen: those are reachable on 80 and 443 only (decision 105). The
 * `kubernetes` Service's address is rewritten to a node's before the
 * policy sees it, so this closes it too.
 */
export const customerEgressPolicy = (
    projectId: Id,
    name: string,
    component: string,
    labels: Readonly<Record<string, string>>,
    nodes: NodeBlocks,
) => ({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name, namespace: namespaceOf(projectId), labels },
    spec: {
        podSelector: { matchLabels: { [COMPONENT_LABEL]: component } },
        policyTypes: ['Egress'],
        egress: [
            {
                to: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } }, podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } }],
                ports: [
                    { port: 53, protocol: 'UDP' },
                    { port: 53, protocol: 'TCP' },
                ],
            },
            { to: [{ podSelector: { matchExpressions: [{ key: DATABASE_POD_LABEL, operator: 'DoesNotExist' }] } }] },
            {
                to: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': INGRESS_NAMESPACE } }, podSelector: { matchLabels: { ...INGRESS_POD_LABELS } } }],
                ports: INGRESS_POD_PORTS.map((port) => ({ port, protocol: 'TCP' })),
            },
            // The key API and the mail API (decisions 168 and 260): the control plane's pods, on those ports only.
            {
                to: [
                    {
                        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': namespaceOf(PLATFORM.project.id) } },
                        podSelector: { matchLabels: { 'app.kubernetes.io/name': CONTROL_PLANE_NAME } },
                    },
                ],
                ports: [KEYS_PORT, MAIL_PORT].map((port) => ({ port, protocol: 'TCP' })),
            },
            {
                to: [
                    { ipBlock: { cidr: '0.0.0.0/0', except: [...EGRESS_EXCEPT_V4, ...nodes.v4] } },
                    { ipBlock: { cidr: '::/0', except: [...EGRESS_EXCEPT_V6, ...nodes.v6] } },
                ],
            },
            {
                to: [...nodes.v4, ...nodes.v6].map((cidr) => ({ ipBlock: { cidr } })),
                ports: NODE_EGRESS_PORTS.map((port) => ({ port, protocol: 'TCP' })),
            },
        ],
    },
});

const envSuffix = databaseEnvSuffix;

export type EnvVar = { readonly name: string; readonly value: string } | { readonly name: string; readonly valueFrom: unknown };

/**
 * The environment a Service's or Job's container gets for its Project's
 * Databases (decision 97): `DATABASE_URL_<NAME>` for each, and the oldest
 * one's also as `DATABASE_URL`; next to each, `DATABASE_READ_URL_<NAME>`
 * and `DATABASE_READ_URL` for its standby (decision 157). The password
 * comes from the Database's `app` Secret through a secretKeyRef, as
 * `OUP_DATABASE_PASSWORD_<NAME>`, and is put into the URLs by Kubernetes'
 * `$(VAR)` expansion, so it never passes through an operator. It goes in
 * unencoded: the control plane's are URL-safe base64 (decision 156),
 * CloudNativePG's own letters and digits. A pod waits until that Secret
 * exists. Set with `env`, these win over a Project Secret of the same name.
 */
export function databaseEnv(projectId: Id, databases: readonly RowDatabase[]): EnvVar[] {
    const sets = databases.map((database) => {
        const password = `OUP_DATABASE_PASSWORD_${envSuffix(database)}`;
        const ref = { id: database.id, projectId, ...(database.postgresName === undefined ? {} : { postgresName: database.postgresName }) };
        // As the definition's own role where it has one (decision 173), else as the Database's owner.
        const user = database.role?.name;
        const urlOf = (connection: DatabaseConnection) =>
            `postgres://${user ?? connection.user}:$(${password})@${connection.host}:${connection.port}/${connection.database}`;
        const secret = database.role === undefined ? databaseAppSecret(database) : databaseRoleSecret(database.role);
        return {
            password: { name: password, valueFrom: { secretKeyRef: { name: secret, key: 'password' } } },
            url: { name: `DATABASE_URL_${envSuffix(database)}`, value: urlOf(databaseConnection(ref)) },
            readUrl: { name: `DATABASE_READ_URL_${envSuffix(database)}`, value: urlOf(databaseReadConnection(ref)) },
        };
    });
    const oldest = sets[0];
    return [
        ...sets.flatMap(({ password, url, readUrl }): EnvVar[] => [password, url, readUrl]),
        ...(oldest === undefined ? [] : [{ name: 'DATABASE_URL', value: oldest.url.value }, { name: 'DATABASE_READ_URL', value: oldest.readUrl.value }]),
    ];
}
