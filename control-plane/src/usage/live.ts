/**
 * What a Project's Resources use now, for the API (ARCHITECTURE.md,
 * decision 124): its pods from Kubernetes, their CPU, memory and disk from
 * the platform's Prometheus, a Bucket's bytes from Garage. Not what is
 * billed: that is the metering pass (meter.ts), which counts whole hours.
 *
 * - CPU: the CPU agent's per-pod total (decision 115) as a rate over two
 *   minutes, so it is the same count metering bills.
 * - Memory: the working set of the pod's cgroup, which is what the kernel
 *   holds against its limit.
 * - A Database instance's disk: its volume's used bytes, or, where the
 *   volumes are directories of the node's disk and report that disk's use
 *   (`shared`, a single node's local-path), Postgres's databases plus its
 *   WAL, which leaves out temporary files.
 * - Each Database's own size (decision 206): Postgres's `pg_database_size`
 *   per instance, as CloudNativePG exports it; its fullest instance, as
 *   for the server's disk. The same for the server's WAL (decision 207).
 * - A Function's requests and CPU milliseconds over the last hour, from the
 *   runner's counters (decision 218), which metering bills by the hour.
 *
 * Without Prometheus, or when it does not answer, the pods are still
 * listed and nothing is measured.
 */
import {
    type Bucket,
    type DatabaseStorage,
    type FunctionResource,
    type PostgresServer,
    type Instance,
    type InstanceRole,
    type InstanceState,
    type Job,
    type Measured,
    type ProjectUsage,
    type ResourceKind,
    type ResourceUsage,
    type Service,
    type Site,
    UUID,
    postgresNamesOf,
    projectNamespace,
} from '@openupstream/sdk';
import type { PodInfo } from '../kube.js';
import type { PrometheusQuery, PrometheusSample } from '../prometheus.js';
import { type Result, ok } from '../result.js';

const UUID_PATTERN = UUID.source.replace(/^\^|\$$/g, '');
/** `db-<id>-1`, `db-<id>-pooler-…`, `svc-<id>-…`, `job-<id>-…`: the Resource's kind and id, and the rest. */
const POD = new RegExp(`^(db|svc|job)-(${UUID_PATTERN})-(.+)$`);
const KIND: Readonly<Record<string, ResourceKind>> = { db: 'postgres_server', svc: 'service', job: 'job' };

const MIB = 2 ** 20;
const GIB = 2 ** 30;

/** The pods' selector: every pod of a Project's Resources carries its id. */
export const projectPods = (projectId: string): string => `openupstream.io/project-id=${projectId}`;

/** Cores per pod, averaged over the last two minutes. */
export const cpuQuery = (namespace: string): string => `sum by (pod) (rate(openupstream_pod_cpu_usage_seconds_total{namespace="${namespace}"}[2m]))`;
/** The pod cgroup's working set: the series without a container. */
export const memoryQuery = (namespace: string): string =>
    `sum by (pod) (container_memory_working_set_bytes{namespace="${namespace}", container="", image=""})`;
/** Used bytes per Database instance, whose volume carries the pod's name. */
export const diskQuery = (namespace: string, volumes: 'dedicated' | 'shared'): string =>
    volumes === 'dedicated'
        ? `max by (persistentvolumeclaim) (kubelet_volume_stats_used_bytes{namespace="${namespace}", persistentvolumeclaim=~"db-.*"})`
        : `sum by (pod) (cnpg_pg_database_size_bytes{namespace="${namespace}"}) + on (pod) sum by (pod) (cnpg_collector_pg_wal{namespace="${namespace}", value="size"})`;

/** Bytes per Postgres database (`datname`) on each Database instance, by pod. */
export const databaseSizeQuery = (namespace: string): string => `max by (pod, datname) (cnpg_pg_database_size_bytes{namespace="${namespace}"})`;

/** Bytes of each Database instance's write-ahead log (`pg_wal`), by pod. */
export const walQuery = (namespace: string): string => `max by (pod) (cnpg_collector_pg_wal{namespace="${namespace}", value="size"})`;

/** A Function's requests or CPU milliseconds over the last hour, per Function, its replicas' series summed. */
export const functionQuery = (counter: 'requests' | 'cpu_ms', projectId: string): string =>
    `sum by (function) (increase(oup_function_${counter}_total{project="${projectId}"}[1h]))`;

/** Per pod; undefined: nothing was measured. */
export interface Measurements {
    readonly cpuCores: ReadonlyMap<string, number>;
    readonly memoryBytes: ReadonlyMap<string, number>;
    readonly diskBytes: ReadonlyMap<string, number>;
    /** Per pod, each Postgres database's bytes by its name. */
    readonly databaseBytes: ReadonlyMap<string, ReadonlyMap<string, number>>;
    readonly walBytes: ReadonlyMap<string, number>;
    /** Per Function id, over the last hour. */
    readonly functionRequests?: ReadonlyMap<string, number>;
    readonly functionCpuMs?: ReadonlyMap<string, number>;
}

/** A Database of a server with the name of its database in Postgres (`postgres_name`; `app` before decision 189). */
export interface ServerDatabase {
    readonly id: string;
    readonly name: string;
    readonly postgresName: string | null;
}

export interface ProjectRows {
    /** Postgres servers (decision 189): what runs and is sized, under the server's id. */
    readonly servers: readonly (Pick<PostgresServer, 'id' | 'name' | 'memoryMb' | 'storageGb'> & { readonly databases: readonly ServerDatabase[] })[];
    readonly services: readonly Service[];
    readonly jobs: readonly Job[];
    readonly buckets: readonly Bucket[];
    readonly functions?: readonly Pick<FunctionResource, 'id' | 'name'>[];
}

const stateOf = (pod: PodInfo): InstanceState => {
    if (pod.terminating === true) {
        return 'stopping';
    }
    if (pod.phase === 'Succeeded') {
        return 'succeeded';
    }
    if (pod.phase === 'Failed') {
        return 'failed';
    }
    if (pod.phase === 'Running') {
        return pod.containers.every((container) => container.state === 'running') ? 'running' : 'restarting';
    }
    return 'starting';
};

const ended = (instance: Instance): boolean => instance.state === 'succeeded' || instance.state === 'failed';

const sum = (values: readonly (number | null)[]): number | null => {
    const known = values.filter((value) => value !== null);
    return known.length === 0 ? null : known.reduce((total, value) => total + value, 0);
};

const largest = (values: readonly (number | null)[]): number | null => {
    const known = values.filter((value) => value !== null);
    return known.length === 0 ? null : Math.max(...known);
};

const round = (value: number | undefined): number | null => (value === undefined || !Number.isFinite(value) ? null : Math.round(value));

/** Each Database of a server with its size on the server's fullest Postgres instance (`pods`); null where none reports it. */
const databasesOf = (databases: readonly ServerDatabase[], pods: readonly string[], measurements: Measurements | undefined): DatabaseStorage[] =>
    databases.map((database) => {
        const postgresName = postgresNamesOf(database.postgresName === null ? {} : { postgresName: database.postgresName }).database;
        const sizes = pods.map((pod) => round(measurements?.databaseBytes.get(pod)?.get(postgresName)));
        return { id: database.id, name: database.name, storageBytes: largest(sizes) };
    });

/**
 * Each Resource with its instances and what they use. `sites` gives a
 * pod's Site by its name; `bucketBytes` a Bucket's size by its id, where
 * Garage answered. Pods of no Resource in `rows` (one just deleted) are
 * left out.
 */
export function usageOf(
    rows: ProjectRows,
    pods: readonly PodInfo[],
    sites: ReadonlyMap<string, Site | null>,
    measurements: Measurements | undefined,
    bucketBytes: ReadonlyMap<string, number>,
): ResourceUsage[] {
    const instances = new Map<string, Instance[]>();
    // Each server's Postgres instances' pods, where its Databases' sizes are measured.
    const postgresPods = new Map<string, string[]>();
    // A Database added to a server has Poolers named after its own id: they are its server's instances too.
    const serverOf = new Map(rows.servers.flatMap((server) => server.databases.map((database) => [database.id, server.id] as const)));
    for (const pod of pods) {
        const match = POD.exec(pod.name);
        if (match === null) {
            continue;
        }
        const [, prefix, id, rest] = match as unknown as [string, string, string, string];
        const kind = KIND[prefix] as ResourceKind;
        // CloudNativePG's own short-lived pods (`db-<id>-1-initdb-…`, `-join-…`) are not instances.
        const role: InstanceRole | undefined =
            kind === 'service' ? 'replica' : kind === 'job' ? 'run' : rest.startsWith('pooler-') ? 'pooler' : /^\d+$/.test(rest) ? 'database' : undefined;
        if (role === undefined) {
            continue;
        }
        const cores = measurements?.cpuCores.get(pod.name);
        const instance: Instance = {
            name: rest,
            role,
            site: sites.get(pod.name) ?? null,
            state: stateOf(pod),
            restarts: pod.containers.reduce((total, container) => total + container.restartCount, 0),
            startedAt: pod.startedAt?.toISOString() ?? null,
            cpuMillicores: round(cores === undefined ? undefined : cores * 1000),
            memoryBytes: round(measurements?.memoryBytes.get(pod.name)),
            storageBytes: role === 'database' ? round(measurements?.diskBytes.get(pod.name)) : null,
        };
        const key = `${kind} ${kind === 'postgres_server' ? (serverOf.get(id) ?? id) : id}`;
        instances.set(key, [...(instances.get(key) ?? []), instance]);
        if (role === 'database') {
            postgresPods.set(key, [...(postgresPods.get(key) ?? []), pod.name]);
        }
    }
    const of = (kind: ResourceKind, id: string): Instance[] => [...(instances.get(`${kind} ${id}`) ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    const used = (list: readonly Instance[], field: 'cpuMillicores' | 'memoryBytes'): number | null => sum(list.filter((instance) => !ended(instance)).map((instance) => instance[field]));
    const none: Measured = { used: null, allocated: null };

    return [
        ...rows.servers.map((database): ResourceUsage => {
            const list = of('postgres_server', database.id);
            // PgBouncers have no size of the customer's choosing: the Database's memory is its instances',
            // used and allocated alike. Its CPU is all its pods', as it is billed (decision 114).
            const postgres = list.filter((instance) => instance.role === 'database');
            const members = postgres.filter((instance) => !ended(instance)).length;
            return {
                kind: 'postgres_server',
                id: database.id,
                name: database.name,
                cpuMillicores: { used: used(list, 'cpuMillicores'), allocated: null },
                memoryBytes: { used: used(postgres, 'memoryBytes'), allocated: database.memoryMb * MIB * Math.max(1, members) },
                storageBytes: { used: largest(list.map((instance) => instance.storageBytes)), allocated: database.storageGb * GIB },
                instances: list,
                databases: databasesOf(database.databases, postgresPods.get(`postgres_server ${database.id}`) ?? [], measurements),
                walBytes: largest((postgresPods.get(`postgres_server ${database.id}`) ?? []).map((pod) => round(measurements?.walBytes.get(pod)))),
            };
        }),
        ...rows.services.map((service): ResourceUsage => {
            const list = of('service', service.id);
            return {
                kind: 'service',
                id: service.id,
                name: service.name,
                cpuMillicores: { used: used(list, 'cpuMillicores'), allocated: service.cpuMillicores * service.replicas },
                memoryBytes: { used: used(list, 'memoryBytes'), allocated: service.memoryMb * MIB * service.replicas },
                storageBytes: none,
                instances: list,
            };
        }),
        ...rows.jobs.map((job): ResourceUsage => {
            const list = of('job', job.id);
            const running = list.filter((instance) => !ended(instance)).length;
            return {
                kind: 'job',
                id: job.id,
                name: job.name,
                cpuMillicores: { used: used(list, 'cpuMillicores'), allocated: job.cpuMillicores * running },
                memoryBytes: { used: used(list, 'memoryBytes'), allocated: job.memoryMb * MIB * running },
                storageBytes: none,
                instances: list,
            };
        }),
        ...rows.buckets.map(
            (bucket): ResourceUsage => ({
                kind: 'bucket',
                id: bucket.id,
                name: bucket.name,
                cpuMillicores: none,
                memoryBytes: none,
                storageBytes: { used: bucketBytes.get(bucket.id) ?? null, allocated: null },
                instances: [],
            }),
        ),
        ...(rows.functions ?? []).map(
            (fn): ResourceUsage => ({
                kind: 'function',
                id: fn.id,
                name: fn.name,
                cpuMillicores: none,
                memoryBytes: none,
                storageBytes: none,
                instances: [],
                // A Function without requests has no series until the runner has loaded it: none is 0.
                lastHour:
                    measurements === undefined
                        ? null
                        : { requests: round(measurements.functionRequests?.get(fn.id) ?? 0) ?? 0, cpuMs: round(measurements.functionCpuMs?.get(fn.id) ?? 0) ?? 0 },
            }),
        ),
    ];
}

const byLabel = (samples: readonly PrometheusSample[], label: string): Map<string, number> =>
    new Map(samples.flatMap((sample) => (sample.labels[label] === undefined ? [] : [[sample.labels[label], sample.value] as const])));

/** Each pod's samples by their `datname`. */
const byPodAndDatabase = (samples: readonly PrometheusSample[]): Map<string, ReadonlyMap<string, number>> =>
    samples.reduce((pods, sample) => {
        const { pod, datname } = sample.labels;
        return pod === undefined || datname === undefined ? pods : pods.set(pod, new Map([...(pods.get(pod) ?? []), [datname, sample.value]]));
    }, new Map<string, ReadonlyMap<string, number>>());

/** The seven queries for a Project; an error when Prometheus does not answer one of them. */
export async function measure(prometheus: PrometheusQuery, projectId: string, volumes: 'dedicated' | 'shared'): Promise<Result<Measurements, string>> {
    const namespace = projectNamespace(projectId);
    const [cpu, memory, disk, databases, wal, requests, cpuMs] = await Promise.all([
        prometheus(cpuQuery(namespace)),
        prometheus(memoryQuery(namespace)),
        prometheus(diskQuery(namespace, volumes)),
        prometheus(databaseSizeQuery(namespace)),
        prometheus(walQuery(namespace)),
        prometheus(functionQuery('requests', projectId)),
        prometheus(functionQuery('cpu_ms', projectId)),
    ]);
    if (!cpu.ok) {
        return cpu;
    }
    if (!memory.ok) {
        return memory;
    }
    if (!disk.ok) {
        return disk;
    }
    if (!databases.ok) {
        return databases;
    }
    if (!wal.ok) {
        return wal;
    }
    if (!requests.ok) {
        return requests;
    }
    if (!cpuMs.ok) {
        return cpuMs;
    }
    return ok({
        cpuCores: byLabel(cpu.value, 'pod'),
        memoryBytes: byLabel(memory.value, 'pod'),
        diskBytes: byLabel(disk.value, volumes === 'dedicated' ? 'persistentvolumeclaim' : 'pod'),
        databaseBytes: byPodAndDatabase(databases.value),
        walBytes: byLabel(wal.value, 'pod'),
        functionRequests: byLabel(requests.value, 'function'),
        functionCpuMs: byLabel(cpuMs.value, 'function'),
    });
}

export const projectUsage = (measuredAt: Date, measured: boolean, resources: ResourceUsage[]): ProjectUsage => ({
    measuredAt: measuredAt.toISOString(),
    measured,
    resources,
});
