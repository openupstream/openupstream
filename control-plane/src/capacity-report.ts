/**
 * How full the installation's nodes are and who fills them, for its admins
 * (ARCHITECTURE.md, decision 183; `GET /v1/admin/capacity`).
 *
 * - Allocatable and requested come from Kubernetes: a node's allocatable,
 *   and what its pods that have not ended request, as the scheduler counts
 *   it (kube.ts `readAllocation`).
 * - A node's use is the whole machine's, from node-exporter: memory in use
 *   (total less available) and the CPU of every mode but idle, iowait and
 *   steal. Its system, k3s and containerd are in it, so it is more than its
 *   pods' sum.
 * - A namespace's use is its pods': CPU from the CPU agent (decision 115),
 *   or from cAdvisor for pods on nodes the agent does not run on (it runs on
 *   the compute nodes only), memory as the pod cgroup's working set, the
 *   figures a Project's usage shows (decision 124).
 *
 * Not what is billed: that is the metering pass (usage/meter.ts).
 */
import { type CapacityReport, type NamespaceCapacity, type NodeCapacity, type Site, type SiteInfo, UUID, projectNamespace } from '@openupstream/sdk';
import { databaseMemoryRoom, largestForNew } from './databases/capacity.js';
import type { Allocation } from './kube.js';
import type { PrometheusQuery, PrometheusSample } from './prometheus.js';
import type { ProjectWithAccount } from './projects/store.js';
import { type Result, ok } from './result.js';
import type { NodeLabels } from './sites.js';

/** Cores per pod over two minutes, from the CPU agent, which counts every namespace on the compute nodes. */
export const POD_CPU_QUERY = 'sum by (namespace, pod) (rate(openupstream_pod_cpu_usage_seconds_total[2m]))';
/** The same from cAdvisor, for the pods on nodes without the CPU agent (the quorum-only ones). */
export const POD_CPU_CADVISOR_QUERY = 'sum by (namespace, pod) (rate(container_cpu_usage_seconds_total{container="", image=""}[2m]))';
/** The pod cgroup's working set: the series without a container. */
export const POD_MEMORY_QUERY = 'sum by (namespace, pod) (container_memory_working_set_bytes{container="", image=""})';
/** node-exporter's series carry its address; `node_uname_info` names the node. */
const byNode = (expression: string) => `sum by (nodename) ((${expression}) * on (instance) group_left (nodename) node_uname_info)`;
export const NODE_CPU_QUERY = byNode('rate(node_cpu_seconds_total{mode!="idle", mode!="iowait", mode!="steal"}[2m])');
export const NODE_MEMORY_QUERY = byNode('node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes');

/** What Prometheus measured; keys are `namespace/pod` or a node's name. */
export interface CapacityMeasurements {
    readonly podCpuCores: ReadonlyMap<string, number>;
    readonly podMemoryBytes: ReadonlyMap<string, number>;
    readonly nodeCpuCores: ReadonlyMap<string, number>;
    readonly nodeMemoryBytes: ReadonlyMap<string, number>;
}

export interface CapacityInput {
    readonly measuredAt: Date;
    readonly allocation: Allocation;
    /** Every node's labels, for its Site and whether it computes. */
    readonly labels: readonly NodeLabels[];
    readonly projects: readonly ProjectWithAccount[];
    /** The platform's own Project, counted with the platform's namespaces. */
    readonly platformProjectId: string;
    readonly sites: readonly SiteInfo[];
    /** undefined when Prometheus is not there or did not answer. */
    readonly measurements: CapacityMeasurements | undefined;
}

const PROJECT_NAMESPACE = new RegExp(`^project-(${UUID.source.replace(/^\^|\$$/g, '')})$`);

const podKey = (namespace: string, pod: string): string => `${namespace}/${pod}`;

const byLabels = (samples: readonly PrometheusSample[], key: (labels: Readonly<Record<string, string>>) => string | undefined): Map<string, number> =>
    new Map(
        samples.flatMap((sample) => {
            const at = key(sample.labels);
            return at === undefined || !Number.isFinite(sample.value) ? [] : [[at, sample.value] as const];
        }),
    );

/** The five queries; an error when Prometheus does not answer one of them. */
export async function measureCapacity(prometheus: PrometheusQuery): Promise<Result<CapacityMeasurements, string>> {
    const answers = await Promise.all(
        [POD_CPU_QUERY, POD_CPU_CADVISOR_QUERY, POD_MEMORY_QUERY, NODE_CPU_QUERY, NODE_MEMORY_QUERY].map((query) => prometheus(query)),
    );
    const failed = answers.find((answer) => !answer.ok);
    if (failed !== undefined && !failed.ok) {
        return failed;
    }
    const [podCpu, podCpuCadvisor, podMemory, nodeCpu, nodeMemory] = answers.map((answer) => (answer.ok ? answer.value : [])) as [
        PrometheusSample[],
        PrometheusSample[],
        PrometheusSample[],
        PrometheusSample[],
        PrometheusSample[],
    ];
    const ofPod = (labels: Readonly<Record<string, string>>) =>
        labels['namespace'] === undefined || labels['pod'] === undefined ? undefined : podKey(labels['namespace'], labels['pod']);
    const ofNode = (labels: Readonly<Record<string, string>>) => labels['nodename'];
    return ok({
        // The agent's count where it has one, as metering bills it; cAdvisor's for the rest.
        podCpuCores: new Map([...byLabels(podCpuCadvisor, ofPod), ...byLabels(podCpu, ofPod)]),
        podMemoryBytes: byLabels(podMemory, ofPod),
        nodeCpuCores: byLabels(nodeCpu, ofNode),
        nodeMemoryBytes: byLabels(nodeMemory, ofNode),
    });
}

/** The report: nodes by name, the live Projects by Account and name, then the platform's namespaces by name. */
export function capacityReport(input: CapacityInput): CapacityReport {
    const { allocation, labels, measurements } = input;
    const labelsOf = new Map(labels.map((node) => [node.name, node]));
    const requestedOn = (node: string, field: 'cpuMillicores' | 'memoryBytes') =>
        allocation.pods.filter((pod) => pod.nodeName === node).reduce((sum, pod) => sum + pod[field], 0);
    const measuredOn = (values: ReadonlyMap<string, number> | undefined, node: string, scale: number) => {
        const value = values?.get(node);
        return value === undefined ? null : Math.round(value * scale);
    };

    const nodes = [...allocation.nodes]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((node): NodeCapacity => {
            const label = labelsOf.get(node.name);
            return {
                name: node.name,
                site: label?.site ?? null,
                compute: label?.compute ?? false,
                ready: label?.ready ?? false,
                cpuMillicores: {
                    allocatable: node.cpuMillicores,
                    requested: requestedOn(node.name, 'cpuMillicores'),
                    used: measuredOn(measurements?.nodeCpuCores, node.name, 1000),
                },
                memoryBytes: {
                    allocatable: node.memoryBytes,
                    requested: requestedOn(node.name, 'memoryBytes'),
                    used: measuredOn(measurements?.nodeMemoryBytes, node.name, 1),
                },
            };
        });

    const podsIn = allocation.pods.reduce(
        (map, pod) => new Map(map).set(pod.namespace, [...(map.get(pod.namespace) ?? []), pod]),
        new Map<string, readonly Allocation['pods'][number][]>(),
    );
    const projectOf = new Map(input.projects.map((project) => [projectNamespace(project.id), project]));
    // A deleted Project only while something of it still runs.
    const listed = input.projects.filter((project) => project.deletedAt === null || podsIn.has(projectNamespace(project.id)));
    const namespaceOf = (namespace: string): NamespaceCapacity => {
        const pods = podsIn.get(namespace) ?? [];
        const project = projectOf.get(namespace);
        const used = (values: ReadonlyMap<string, number> | undefined, scale: number) =>
            values === undefined ? null : Math.round(pods.reduce((sum, pod) => sum + (values.get(podKey(namespace, pod.name)) ?? 0), 0) * scale);
        return {
            namespace,
            project:
                project === undefined
                    ? null
                    : {
                          id: project.id,
                          name: project.name,
                          accountId: project.accountId,
                          accountName: project.accountName,
                          deletedAt: project.deletedAt?.toISOString() ?? null,
                      },
            platform: project === undefined ? !PROJECT_NAMESPACE.test(namespace) : project.id === input.platformProjectId,
            pods: pods.length,
            cpuMillicores: { requested: pods.reduce((sum, pod) => sum + pod.cpuMillicores, 0), used: used(measurements?.podCpuCores, 1000) },
            memoryBytes: { requested: pods.reduce((sum, pod) => sum + pod.memoryBytes, 0), used: used(measurements?.podMemoryBytes, 1) },
        };
    };
    const names = [...new Set([...listed.map((project) => projectNamespace(project.id)), ...podsIn.keys()])];
    const label = (row: NamespaceCapacity) => (row.project === null ? row.namespace : `${row.project.accountName}\u0000${row.project.name}`);
    // The customers' first, then the platform's; in each, live Projects, then deleted ones, then namespaces without one.
    const rank = (row: NamespaceCapacity) => (row.project === null ? 2 : row.project.deletedAt === null ? 0 : 1);
    const order = (a: NamespaceCapacity, b: NamespaceCapacity) =>
        Number(a.platform) - Number(b.platform) || rank(a) - rank(b) || label(a).localeCompare(label(b));
    const namespaces = names.map(namespaceOf).sort(order);

    // What a Database instance could still take on each compute node that is Ready, and which Site it is in.
    const siteOf = new Map(nodes.flatMap((node): [string, Site][] => (node.compute && node.ready && node.site !== null ? [[node.name, node.site]] : [])));
    const room = new Map(
        nodes
            .filter((node) => siteOf.has(node.name))
            .map((node) => [
                node.name,
                databaseMemoryRoom({
                    memoryBytes: node.memoryBytes.allocatable - node.memoryBytes.requested,
                    cpuMillicores: node.cpuMillicores.allocatable - node.cpuMillicores.requested,
                }),
            ]),
    );
    const largestDatabase = [...new Set(siteOf.values())].sort().map((site) => ({ site, memoryBytes: largestForNew(room, siteOf, site) }));

    return {
        measuredAt: input.measuredAt.toISOString(),
        measured: measurements !== undefined,
        nodes,
        namespaces,
        largestDatabase,
        sites: [...input.sites],
    };
}
