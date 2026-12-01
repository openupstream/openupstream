/**
 * What the Functions operator writes (ARCHITECTURE.md, "Functions";
 * decisions 216 and 217), as pure functions of the control plane's rows,
 * the Functions' Secrets and the Nodes.
 *
 * The runner's configuration (function-runner/README.md) is the Secret
 * `function-runner-config` in the namespace `function-runner`, a Secret
 * because each Function's environment carries the values of the Secrets it
 * names. Per Function: its component, which the runner fetches by digest
 * from the control plane's components port into `/components/<project
 * id>/<hex>.wasm`, its limits, its environment and its origins, addressed
 * as the Routes operator addresses them.
 *
 * And the NetworkPolicies the runner's static ones cannot hold
 * (infra/function-runner): `function-runner-nodes`, the nodes' own
 * addresses on 80 and 443 only (decision 105), and in each Project
 * namespace whose Functions name a Service, `function-origins`, which
 * admits the runner's pods to exactly those Services' pods on their ports.
 * The runner's own check keeps one Project's Function off another's
 * Services (ADR-0010).
 */
import {
    COMPONENTS_PORT,
    CONTROL_PLANE_NAME,
    type FunctionRow,
    PLATFORM,
    SERVICE_ID_LABEL,
    componentPath,
    projectNamespace,
    serviceObjectName,
} from '@openupstream/sdk';
import type { KubeObject } from '../kube.js';
import { COMPONENT_LABEL, LABELS, MANAGED_BY, NODE_EGRESS_PORTS } from '../kubernetes.js';
import type { NodeAddresses, NodeBlocks } from '../nodes.js';
import { GARAGE_WEB } from '../routes/manifests.js';

export { COMPONENT_LABEL } from '../kubernetes.js';
export const FUNCTIONS_COMPONENT = 'functions';

/** Where the runner runs (infra/function-runner), and the label of its pods. */
export const RUNNER_NAMESPACE = 'function-runner';
export const RUNNER_POD_LABELS = { 'app.kubernetes.io/name': 'function-runner' } as const;
/** The runner's configuration: created empty by platform.sh, written by this operator, mounted by the runner. */
export const RUNNER_CONFIG_SECRET = 'function-runner-config';
export const RUNNER_CONFIG_KEY = 'functions.json';
/** The runner's emptyDir its components are fetched into. */
export const COMPONENTS_DIRECTORY = '/components';

/** The control plane's components port, `componentPath` without its digest and Project. */
export const COMPONENTS_URL = `http://${CONTROL_PLANE_NAME}.${projectNamespace(PLATFORM.project.id)}.svc.cluster.local:${COMPONENTS_PORT}${componentPath('', '').replace(/\/+$/, '')}`;

/** The kinds this operator prunes, by its label. The runner's configuration Secret is never deleted. */
export const PRUNED_KINDS = [{ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy' }] as const;

export interface RunnerOrigin {
    readonly address: string;
    readonly host?: string;
}

export interface RunnerFunction {
    readonly component: string;
    readonly digest: string;
    readonly projectId: string;
    readonly memoryMb: number;
    readonly cpuMs: number;
    readonly timeoutMs: number;
    readonly concurrency: number;
    readonly env: Readonly<Record<string, string>>;
    readonly origins: Readonly<Record<string, RunnerOrigin>>;
}

export interface RunnerConfig {
    readonly componentsUrl: string;
    readonly nodeAddresses: readonly string[];
    readonly functions: Readonly<Record<string, RunnerFunction>>;
}

/** A Function's Secrets' values, decoded, by Function id; a Function without an entry has no Secret written yet. */
export type FunctionSecrets = ReadonlyMap<string, Readonly<Record<string, string>>>;

const byKey = <T>(entries: readonly (readonly [string, T])[]): Record<string, T> =>
    Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** Where the runner keeps a component: by Project and the digest's hex, so the same bytes are one file. */
export const componentFile = (projectId: string, digest: string): string =>
    `${COMPONENTS_DIRECTORY}/${projectId}/${digest.replace(/^sha256:/, '')}.wasm`;

/** A Bucket through Garage's website endpoint, which picks it by Host; a Service at its Kubernetes Service, as the Routes operator sends a Route there. */
export const originOf = (row: FunctionRow, origin: FunctionRow['origins'][number]): RunnerOrigin =>
    origin.kind === 'bucket'
        ? { address: `${GARAGE_WEB.host}:${GARAGE_WEB.port}`, host: origin.bucketName }
        : { address: `${serviceObjectName({ id: origin.serviceId })}.${projectNamespace(row.projectId)}.svc.cluster.local:${origin.port}` };

/**
 * A Function's environment as a Service's container gets it
 * (containerEnvironment in ../kubernetes.ts): its Secrets' values, and its
 * Variables over a Secret of the same name, as `env` wins over `envFrom`.
 * The platform sets nothing of its own in a Function.
 */
export const environmentOf = (row: FunctionRow, secrets: Readonly<Record<string, string>>): Record<string, string> =>
    byKey(Object.entries({ ...secrets, ...row.variables }));

export interface PlannedConfig {
    readonly config: RunnerConfig;
    /** Functions left out this pass: they name Secrets that are not written yet. */
    readonly waiting: readonly string[];
}

/**
 * The runner's configuration; stable for the same input, so an unchanged one
 * is never written again. A Function waiting for its Secret keeps the entry
 * it has in `previous` (the configuration the runner holds), so one that
 * starts naming a Secret goes on serving meanwhile; a new one is left out.
 */
export function runnerConfig(
    rows: readonly FunctionRow[],
    secrets: FunctionSecrets,
    nodes: readonly NodeAddresses[],
    previous: Readonly<Record<string, RunnerFunction>> = {},
): PlannedConfig {
    const waiting = rows.filter((row) => row.secrets.length > 0 && !secrets.has(row.id)).map((row) => row.id);
    const ready = rows.filter((row) => !waiting.includes(row.id));
    const kept = waiting.flatMap((id): [string, RunnerFunction][] => {
        const entry = previous[id];
        return entry === undefined ? [] : [[id, entry]];
    });
    const functions = byKey([
        ...kept,
        ...ready.map((row): [string, RunnerFunction] => [
            row.id,
            {
                component: componentFile(row.projectId, row.componentDigest),
                digest: row.componentDigest,
                projectId: row.projectId,
                memoryMb: row.memoryMb,
                cpuMs: row.cpuMs,
                timeoutMs: row.timeoutMs,
                concurrency: row.concurrency,
                env: environmentOf(row, row.secrets.length > 0 ? (secrets.get(row.id) ?? {}) : {}),
                origins: byKey(row.origins.map((origin): [string, RunnerOrigin] => [origin.name, originOf(row, origin)])),
            },
        ]),
    ]);
    const nodeAddresses = [...new Set(nodes.flatMap((node) => node.addresses))].sort();
    return { config: { componentsUrl: COMPONENTS_URL, nodeAddresses, functions }, waiting };
}

/** The configuration file's text. */
export const configText = (config: RunnerConfig): string => `${JSON.stringify(config, null, 2)}\n`;

const labels = { [LABELS.managedBy]: MANAGED_BY, [COMPONENT_LABEL]: FUNCTIONS_COMPONENT } as const;

export const runnerConfigSecret = (text: string): KubeObject => ({
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name: RUNNER_CONFIG_SECRET, namespace: RUNNER_NAMESPACE, labels },
    type: 'Opaque',
    data: { [RUNNER_CONFIG_KEY]: Buffer.from(text, 'utf8').toString('base64') },
});

/** The nodes' own addresses, on the ingress's ports only, as for a Service's pods (decision 105). */
export const nodesPolicy = (nodes: NodeBlocks): KubeObject => ({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: 'function-runner-nodes', namespace: RUNNER_NAMESPACE, labels },
    spec: {
        podSelector: { matchLabels: { ...RUNNER_POD_LABELS } },
        policyTypes: ['Egress'],
        egress: [
            {
                to: [...nodes.v4, ...nodes.v6].map((cidr) => ({ ipBlock: { cidr } })),
                ports: NODE_EGRESS_PORTS.map((port) => ({ port, protocol: 'TCP' })),
            },
        ],
    },
});

/**
 * Admits the runner's pods to the pods of the Services a Project's
 * Functions name as origins, on those Services' ports (a Service's port is
 * its container's, services/manifests.ts). Policies add up, so the pods
 * keep what project-isolation allows. One policy per namespace, so the
 * pods of one origin Service also accept the runner on another's port.
 */
export const originsPolicy = (projectId: string, services: readonly { readonly serviceId: string; readonly port: number }[]): KubeObject => ({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: 'function-origins', namespace: projectNamespace(projectId), labels: { ...labels, [LABELS.projectId]: projectId } },
    spec: {
        podSelector: { matchExpressions: [{ key: SERVICE_ID_LABEL, operator: 'In', values: [...new Set(services.map((s) => s.serviceId))].sort() }] },
        policyTypes: ['Ingress'],
        ingress: [
            {
                from: [
                    {
                        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': RUNNER_NAMESPACE } },
                        podSelector: { matchLabels: { ...RUNNER_POD_LABELS } },
                    },
                ],
                ports: [...new Set(services.map((s) => s.port))].sort((a, b) => a - b).map((port) => ({ port, protocol: 'TCP' })),
            },
        ],
    },
});

/** The NetworkPolicies: the nodes' for the runner, then one per Project whose Functions name a Service. */
export function planPolicies(rows: readonly FunctionRow[], nodes: NodeBlocks): KubeObject[] {
    const byProject = new Map<string, { serviceId: string; port: number }[]>();
    for (const row of rows) {
        for (const origin of row.origins) {
            if (origin.kind === 'service') {
                byProject.set(row.projectId, [...(byProject.get(row.projectId) ?? []), { serviceId: origin.serviceId, port: origin.port }]);
            }
        }
    }
    return [nodesPolicy(nodes), ...[...byProject].map(([projectId, services]) => originsPolicy(projectId, services))];
}
