/**
 * Metering (ARCHITECTURE.md, "Metering and billing"; decision 114): every
 * completed hour becomes usage events, one per Resource and unit, which the
 * billing service rates once a month.
 *
 * - `cpu_hours_1x`, `cpu_hours_2x`, `cpu_hours_4x`: the configured CPU, as
 *   Services' and Jobs' pods request it, in cores × hours (decision 195):
 *   each running Service pod for the minutes it ran, each Job run for
 *   exactly the seconds it ran. One unit per CPU burst (decision 198), each
 *   with its own price; a pod's burst is its CPU limit over its request.
 *   What a pod bursts beyond its request is not billed. A Database's CPU
 *   follows its memory (decision 151) and is in the price of its memory, so
 *   it has no CPU event. Until decision 195 the unit was `cpu_seconds`, the
 *   CPU used, from the CPU agent.
 * - `postgres_memory_gb_hours` and `postgres_storage_gb_hours` (a
 *   production Postgres server, decision 200), `postgres_dev_memory_gb_hours`
 *   and `postgres_dev_storage_gb_hours` (a development one, decision 201):
 *   a server's memory and volume size from its row, once (a standby, its
 *   CPU and backups are in the price), for the part of the hour it existed,
 *   in the units of the tier it has when the hour is metered. Until
 *   decision 200 they were `memory_gb_hours` and `storage_gb_hours`.
 * - `memory_gb_hours`: the configured size of Services and Jobs, from
 *   Prometheus, each running pod's memory limit
 *   for the minutes it ran, so replicas, rollouts and runs count and a
 *   deleted Service's last hour is not lost. The limit, not the request:
 *   a Service's request is to follow its measured use (decision 193), its
 *   limit stays the memory it configured, which is what it pays for.
 * - `storage_gb_hours`: a Bucket's bytes as Garage counts them.
 * - `egress_gb`: the response bytes Traefik sent for the rules of the
 *   Resource's IngressRoutes (`domain-<id>-svc-<id>`, `domain-<id>-bucket-<id>`,
 *   `domain-<id>-fn-<id>`).
 * - `function_requests` and `function_cpu_ms` (decisions 211 and 218): a
 *   Function's requests, whatever their outcome, and the 1 ms ticks they
 *   ran through, from the runner's counters (`oup_function_requests_total`,
 *   `oup_function_cpu_ms_total`, one series per Function and replica),
 *   under the Project of the Function's row, or of the counters' `project`
 *   label for a Function deleted since.
 * - `mail_recipients` (decisions 244 and 270): the recipients a Mail
 *   domain's Messages were accepted for in the hour, whatever became of
 *   them, and their bytes times the recipients as its `egress_gb`. From the
 *   rows kept beside the Messages, which a deleted Project's outlive.
 *
 * GB is 2^30 bytes throughout, as the sizes are. Each hour is metered once
 * all its figures could be read; until then it is tried again, and an
 * emitter that wrote some events already cannot bill twice (one event per
 * Resource, unit and interval start, `on conflict do nothing`).
 *
 * `eventsForHour` is pure; `meteringPass` reads, decides and writes.
 */
import { CPU_BURSTS, type CpuBurst, DEFAULT_CPU_BURST, type PostgresTier, type ResourceKind, type UsageUnit, UUID } from '@openupstream/sdk';
import type pg from 'pg';
import type { ObjectStorage } from '../garage.js';
import type { PrometheusQuery, PrometheusSample } from '../prometheus.js';
import { type Result, err, ok } from '../result.js';

export const HOUR_MS = 3600_000;
const GiB = 1024 ** 3;

export interface UsageEventInput {
    readonly accountId: string;
    readonly projectId: string;
    readonly kind: ResourceKind;
    readonly resourceId: string;
    readonly unit: UsageUnit;
    readonly quantity: number;
}

export interface MeteredDatabase {
    readonly id: string;
    readonly projectId: string;
    readonly memoryMb: number;
    readonly storageGb: number;
    readonly tier: PostgresTier;
    readonly createdAt: Date;
    readonly deletedAt: Date | undefined;
}

/** A Postgres server's memory and storage units, per tier (decisions 200 and 201). */
export const POSTGRES_UNITS: Readonly<Record<PostgresTier, { readonly memory: UsageUnit; readonly storage: UsageUnit }>> = {
    production: { memory: 'postgres_memory_gb_hours', storage: 'postgres_storage_gb_hours' },
    development: { memory: 'postgres_dev_memory_gb_hours', storage: 'postgres_dev_storage_gb_hours' },
};

export interface MeteredBucket {
    readonly id: string;
    readonly projectId: string;
    readonly bytes: number;
    readonly createdAt: Date;
    readonly deletedAt: Date | undefined;
}

/** What a Mail domain's Messages of the hour came to. */
export interface MeteredMail {
    readonly mailDomainId: string;
    readonly projectId: string;
    readonly accountId: string;
    readonly recipients: number;
    /** Each Message's bytes times its recipients. */
    readonly bytes: number;
}

/** One run of a Job (a pod), from kube-state-metrics: when it started and ended, its memory limit and its CPU request. */
export interface JobRun {
    readonly namespace: string;
    readonly pod: string;
    readonly start: Date;
    /** Its completion, or when it was last seen (a run stopped or still running). */
    readonly end: Date;
    readonly memoryBytes: number;
    /** Its CPU request in cores; 0 when kube-state-metrics has none. */
    readonly cpuCores: number;
    /** Its CPU limit over its request (decision 198); undefined when not known. */
    readonly cpuBurst?: number | undefined;
}

export interface HourFigures {
    /** CPU requested by running Service pods, in core-minutes, per (namespace, pod). */
    readonly cpu: readonly PrometheusSample[];
    /** Each Service pod's CPU limit over its request (decision 198), per (namespace, pod); absent: not known. */
    readonly cpuBurst?: readonly PrometheusSample[];
    /** Memory limits of running Service pods, in byte-minutes, per (namespace, pod). */
    readonly memory: readonly PrometheusSample[];
    /** Job runs that overlapped the hour: their memory and CPU for exactly the time they ran (a run lasts seconds, too short to sample). */
    readonly jobRuns: readonly JobRun[];
    /** Response bytes per Traefik service over the hour. */
    readonly egress: readonly PrometheusSample[];
    /** Requests per Function (labels `function`, `project`) over the hour. */
    readonly functionRequests?: readonly PrometheusSample[];
    /** CPU milliseconds per Function (labels `function`, `project`) over the hour. */
    readonly functionCpuMs?: readonly PrometheusSample[];
    /** Each existing Function's Project, from its row. */
    readonly projectOfFunction?: ReadonlyMap<string, string>;
    readonly databases: readonly MeteredDatabase[];
    readonly buckets: readonly MeteredBucket[];
    readonly mail?: readonly MeteredMail[];
    /** Each Project's Account, deleted Projects included. */
    readonly accountOf: ReadonlyMap<string, string>;
}

const UUID_PATTERN = UUID.source.replace(/^\^|\$$/g, '');
const POD = new RegExp(`^(db|svc|job)-(${UUID_PATTERN})(-|$)`);
const NAMESPACE = new RegExp(`^project-(${UUID_PATTERN})$`);
/**
 * Traefik's name for one rule's service: `<namespace>-<IngressRoute>-<hash
 * of the rule>@kubernetescrd`, the IngressRoute being `domain-<id>-bucket-<id>`,
 * `domain-<id>-svc-<id>` or `domain-<id>-fn-<id>` (one per Domain and
 * Resource, decision 114). A rule with one Kubernetes Service is named so
 * whatever the Service's type: a Bucket's and a Function's are ExternalName
 * Services (`garage-web`, `function-runner`) in the Project's namespace.
 */
const TRAEFIK_SERVICE = new RegExp(`^project-(${UUID_PATTERN})-domain-${UUID_PATTERN}-(svc|bucket|fn)-(${UUID_PATTERN})-[0-9a-f]+@kubernetescrd$`);

const KIND_OF_PREFIX: Readonly<Record<string, ResourceKind>> = { db: 'postgres_server', svc: 'service', job: 'job', bucket: 'bucket', fn: 'function' };
const FUNCTION_ID = new RegExp(`^${UUID_PATTERN}$`);

/** The share of the hour [start, start + 1 h) a Resource existed. */
export const shareOfHour = (start: Date, createdAt: Date, deletedAt: Date | undefined): number => {
    const end = start.getTime() + HOUR_MS;
    const from = Math.max(start.getTime(), createdAt.getTime());
    const to = Math.min(end, deletedAt?.getTime() ?? end);
    return Math.max(0, to - from) / HOUR_MS;
};

const round = (quantity: number): number => Math.round(quantity * 1e6) / 1e6;

const CPU_UNIT: Readonly<Record<CpuBurst, UsageUnit>> = { 1: 'cpu_hours_1x', 2: 'cpu_hours_2x', 4: 'cpu_hours_4x' };

/**
 * The unit a pod's CPU is billed in, from its CPU limit over its request:
 * the nearest CPU burst (the ratio of whole millicores is exact), the
 * default when it is not known.
 */
export const cpuUnitOf = (ratio: number | undefined): UsageUnit => {
    if (ratio === undefined || !Number.isFinite(ratio)) {
        return CPU_UNIT[DEFAULT_CPU_BURST];
    }
    const nearest = CPU_BURSTS.reduce((best, burst) => (Math.abs(burst - ratio) < Math.abs(best - ratio) ? burst : best));
    return CPU_UNIT[nearest];
};

export function eventsForHour(start: Date, figures: HourFigures): { readonly events: UsageEventInput[]; readonly unattributed: number } {
    const sums = new Map<string, { projectId: string; kind: ResourceKind; resourceId: string; unit: UsageUnit; quantity: number }>();
    let unattributed = 0;
    const add = (projectId: string, kind: ResourceKind, resourceId: string, unit: UsageUnit, quantity: number) => {
        if (!(quantity > 0) || !Number.isFinite(quantity)) {
            return;
        }
        const key = `${resourceId} ${unit}`;
        const seen = sums.get(key);
        sums.set(key, { projectId, kind, resourceId, unit, quantity: (seen?.quantity ?? 0) + quantity });
    };
    const fromPods = (samples: readonly PrometheusSample[], unitOf: UsageUnit | ((sample: PrometheusSample) => UsageUnit), scale: number) => {
        for (const sample of samples) {
            const unit = typeof unitOf === 'string' ? unitOf : unitOf(sample);
            const projectId = NAMESPACE.exec(sample.labels['namespace'] ?? '')?.[1];
            const pod = POD.exec(sample.labels['pod'] ?? '');
            const kind = KIND_OF_PREFIX[pod?.[1] ?? ''];
            if (projectId === undefined || pod?.[2] === undefined || kind === undefined) {
                unattributed += 1;
                continue;
            }
            add(projectId, kind, pod[2], unit, sample.value * scale);
        }
    };
    // Core-minutes to core-hours, in the unit of each pod's CPU burst.
    const podKey = (sample: PrometheusSample) => `${sample.labels['namespace'] ?? ''}/${sample.labels['pod'] ?? ''}`;
    const bursts = new Map((figures.cpuBurst ?? []).map((sample) => [podKey(sample), sample.value]));
    fromPods(figures.cpu, (sample) => cpuUnitOf(bursts.get(podKey(sample))), 1 / 60);
    // Byte-minutes to GB-hours.
    fromPods(figures.memory, 'memory_gb_hours', 1 / 60 / GiB);
    for (const run of figures.jobRuns) {
        const share = shareOfHour(start, run.start, run.end);
        const labels = { namespace: run.namespace, pod: run.pod };
        fromPods([{ labels, value: run.memoryBytes * share }], 'memory_gb_hours', 1 / GiB);
        fromPods([{ labels, value: run.cpuCores * share }], cpuUnitOf(run.cpuBurst), 1);
    }
    for (const sample of figures.egress) {
        const service = TRAEFIK_SERVICE.exec(sample.labels['service'] ?? '');
        const kind = KIND_OF_PREFIX[service?.[2] ?? ''];
        if (service?.[1] === undefined || service[3] === undefined || kind === undefined) {
            unattributed += 1;
            continue;
        }
        add(service[1], kind, service[3], 'egress_gb', sample.value / GiB);
    }
    const fromFunctions = (samples: readonly PrometheusSample[], unit: UsageUnit) => {
        for (const sample of samples) {
            const id = sample.labels['function'] ?? '';
            const projectId = figures.projectOfFunction?.get(id) ?? sample.labels['project'];
            if (!FUNCTION_ID.test(id) || projectId === undefined || !FUNCTION_ID.test(projectId)) {
                unattributed += 1;
                continue;
            }
            add(projectId, 'function', id, unit, sample.value);
        }
    };
    fromFunctions(figures.functionRequests ?? [], 'function_requests');
    fromFunctions(figures.functionCpuMs ?? [], 'function_cpu_ms');
    for (const database of figures.databases) {
        const share = shareOfHour(start, database.createdAt, database.deletedAt);
        const units = POSTGRES_UNITS[database.tier];
        add(database.projectId, 'postgres_server', database.id, units.memory, (database.memoryMb / 1024) * share);
        add(database.projectId, 'postgres_server', database.id, units.storage, database.storageGb * share);
    }
    for (const bucket of figures.buckets) {
        add(bucket.projectId, 'bucket', bucket.id, 'storage_gb_hours', (bucket.bytes / GiB) * shareOfHour(start, bucket.createdAt, bucket.deletedAt));
    }
    for (const mail of figures.mail ?? []) {
        add(mail.projectId, 'mail_domain', mail.mailDomainId, 'mail_recipients', mail.recipients);
        add(mail.projectId, 'mail_domain', mail.mailDomainId, 'egress_gb', mail.bytes / GiB);
    }
    // A Project's row may be gone by now; its Mail still names the Account.
    const accountOf = new Map([...(figures.mail ?? []).map((mail) => [mail.projectId, mail.accountId] as const), ...figures.accountOf]);
    const events = [...sums.values()].flatMap((sum): UsageEventInput[] => {
        const accountId = accountOf.get(sum.projectId);
        if (accountId === undefined) {
            unattributed += 1;
            return [];
        }
        return [{ accountId, projectId: sum.projectId, kind: sum.kind, resourceId: sum.resourceId, unit: sum.unit, quantity: round(sum.quantity) }];
    });
    return { events: events.filter((event) => event.quantity > 0), unattributed };
}

const PROJECTS = 'namespace=~"project-.*"';
/**
 * A resource of Service pods while Running, from their requests or limits,
 * summed minute by minute over the hour: each is the configured size where
 * billing reads it.
 */
const serviceMinutes = (metric: 'requests' | 'limits', resource: 'memory' | 'cpu') =>
    `sum by (namespace, pod) (sum_over_time((sum by (namespace, pod) (kube_pod_container_resource_${metric}{${PROJECTS}, resource="${resource}", pod=~"svc-.*"}) * on (namespace, pod) (max by (namespace, pod) (kube_pod_status_phase{${PROJECTS}, phase="Running"}) == 1))[1h:1m]))`;
/** Byte-minutes of Service pods' memory limits while Running: the configured memory (decision 193). */
export const MEMORY_QUERY = serviceMinutes('limits', 'memory');
/** Core-minutes of CPU requested by Service pods while Running (decision 195): the configured CPU, not what they used nor their limit. */
export const CPU_QUERY = serviceMinutes('requests', 'cpu');
const cpuOf = (metric: 'requests' | 'limits', pods: string) => `sum by (namespace, pod) (kube_pod_container_resource_${metric}{${PROJECTS}, resource="cpu", pod=~"${pods}"})`;
/** Each pod's CPU limit over its request in the hour (decision 198): its CPU burst, which names the unit its CPU is billed in. */
const cpuBurstQuery = (pods: string) => `max by (namespace, pod) (max_over_time((${cpuOf('limits', pods)} / ${cpuOf('requests', pods)})[1h:1m]))`;
export const CPU_BURST_QUERY = cpuBurstQuery('svc-.*');
const JOB_PODS = `${PROJECTS}, pod=~"job-.*"`;
/** Job runs seen in the hour: start (epoch seconds), completion, last seen, memory limit and CPU request. */
export const JOB_START_QUERY = `max by (namespace, pod) (max_over_time(kube_pod_start_time{${JOB_PODS}}[1h]))`;
export const JOB_COMPLETION_QUERY = `max by (namespace, pod) (max_over_time(kube_pod_completion_time{${JOB_PODS}}[1h]))`;
export const JOB_LAST_SEEN_QUERY = `max by (namespace, pod) (max_over_time(timestamp(kube_pod_start_time{${JOB_PODS}})[1h:30s]))`;
export const JOB_MEMORY_QUERY = `sum by (namespace, pod) (max_over_time(kube_pod_container_resource_limits{${JOB_PODS}, resource="memory"}[1h]))`;
export const JOB_CPU_QUERY = `sum by (namespace, pod) (max_over_time(kube_pod_container_resource_requests{${JOB_PODS}, resource="cpu"}[1h]))`;
export const JOB_CPU_BURST_QUERY = cpuBurstQuery('job-.*');

/** Job runs from the five queries' answers; a run needs at least a start and a memory limit. */
export function jobRunsOf(
    starts: readonly PrometheusSample[],
    completions: readonly PrometheusSample[],
    lastSeen: readonly PrometheusSample[],
    memory: readonly PrometheusSample[],
    cpu: readonly PrometheusSample[] = [],
    cpuBurst: readonly PrometheusSample[] = [],
): JobRun[] {
    const key = (sample: PrometheusSample) => `${sample.labels['namespace'] ?? ''}/${sample.labels['pod'] ?? ''}`;
    const byKey = (samples: readonly PrometheusSample[]) => new Map(samples.map((sample) => [key(sample), sample.value]));
    const [completion, seen, bytes, cores, bursts] = [byKey(completions), byKey(lastSeen), byKey(memory), byKey(cpu), byKey(cpuBurst)];
    return starts.flatMap((sample): JobRun[] => {
        const end = completion.get(key(sample)) ?? seen.get(key(sample));
        const memoryBytes = bytes.get(key(sample));
        return end === undefined || memoryBytes === undefined
            ? []
            : [
                  {
                      namespace: sample.labels['namespace'] ?? '',
                      pod: sample.labels['pod'] ?? '',
                      start: new Date(sample.value * 1000),
                      end: new Date(end * 1000),
                      memoryBytes,
                      cpuCores: cores.get(key(sample)) ?? 0,
                      cpuBurst: bursts.get(key(sample)),
                  },
              ];
    });
}
/** Whether Prometheus scraped anything at the hour's end: without that, empty answers mean no data, not no usage. */
export const COVERAGE_QUERY = 'count(up == 1)';
/** Response bytes per rule's service over the hour. */
export const EGRESS_QUERY = `sum by (service) (increase(traefik_service_responses_bytes_total{service=~"project-.*@kubernetescrd"}[1h]))`;
/** A Function's requests and CPU milliseconds over the hour, its replicas' series summed; increase() handles a runner's restart. */
export const FUNCTION_REQUESTS_QUERY = 'sum by (function, project) (increase(oup_function_requests_total[1h]))';
export const FUNCTION_CPU_QUERY = 'sum by (function, project) (increase(oup_function_cpu_ms_total[1h]))';

export interface MeteringDeps {
    readonly pool: pg.Pool;
    readonly prometheus: PrometheusQuery;
    readonly storage: ObjectStorage;
    readonly log: (entry: Record<string, unknown>) => void;
    readonly now?: () => Date;
}

/** How long after an hour ends its last scrapes are surely in Prometheus. */
export const SETTLE_MS = 5 * 60_000;
/** Prometheus keeps 15 days; an hour older than this cannot be metered any more. */
export const CATCH_UP_MS = 14 * 24 * HOUR_MS;
const HOURS_PER_PASS = 24;
/**
 * How long an hour Prometheus has no samples for waits (it may be catching
 * up after a restart) before it is recorded with the rows' figures only,
 * so it cannot hold back every later hour.
 */
export const NO_DATA_WAIT_MS = 2 * HOUR_MS;

/** The hours to meter now, oldest first: after the last metered one (or the last full hour), up to HOURS_PER_PASS. */
export function hoursToMeter(lastMetered: Date | undefined, now: Date): Date[] {
    const lastComplete = Math.floor((now.getTime() - SETTLE_MS) / HOUR_MS) * HOUR_MS - HOUR_MS;
    const earliest = Math.ceil((now.getTime() - CATCH_UP_MS) / HOUR_MS) * HOUR_MS;
    const first = Math.max(lastMetered === undefined ? lastComplete : lastMetered.getTime() + HOUR_MS, earliest);
    const hours: Date[] = [];
    for (let hour = first; hour <= lastComplete && hours.length < HOURS_PER_PASS; hour += HOUR_MS) {
        hours.push(new Date(hour));
    }
    return hours;
}

export async function meteringPass(deps: MeteringDeps): Promise<void> {
    const now = deps.now?.() ?? new Date();
    const { rows } = await deps.pool.query<{ hour: Date | null }>('select max(hour) as hour from metered_hours');
    const hours = hoursToMeter(rows[0]?.hour ?? undefined, now);
    const first = hours[0];
    if (first === undefined) {
        return;
    }
    const sizes = await bucketSizes(deps, first);
    if (!sizes.ok) {
        deps.log({ msg: 'metering: hour not metered yet', hour: first.toISOString(), error: sizes.error });
        return;
    }
    for (const hour of hours) {
        const metered = await meterHour(deps, hour, now, sizes.value);
        if (!metered.ok) {
            deps.log({ msg: 'metering: hour not metered yet', hour: hour.toISOString(), error: metered.error });
            return;
        }
        deps.log({ msg: 'metering: hour metered', hour: hour.toISOString(), events: metered.value.events, unattributed: metered.value.unattributed });
    }
}

/**
 * The bytes of every Bucket that lived since `since`, by Garage bucket id,
 * read once per pass and in parallel: Garage has no history, so every hour
 * gets the size of now. A Bucket Garage cannot answer for (a deleted one
 * whose objects are gone, or one out of step) counts as empty and is logged;
 * only Garage answering for none at all holds the hour back.
 */
async function bucketSizes(deps: MeteringDeps, since: Date): Promise<Result<Map<string, number>, string>> {
    const { rows } = await deps.pool.query<{ garage_bucket_id: string; deleted_at: Date | null }>(
        'select garage_bucket_id, deleted_at from buckets where deleted_at is null or deleted_at > $1',
        [since],
    );
    const answers = await Promise.all(rows.map(async (row) => ({ row, bytes: await deps.storage.bucketBytes(row.garage_bucket_id) })));
    const live = answers.filter(({ row }) => row.deleted_at === null);
    if (live.length > 0 && live.every(({ bytes }) => !bytes.ok)) {
        const first = live[0]?.bytes;
        return err(`Garage: ${first !== undefined && !first.ok ? first.error : 'no answer'}`);
    }
    const unreadable = live.filter(({ bytes }) => !bytes.ok).map(({ row }) => row.garage_bucket_id);
    if (unreadable.length > 0) {
        deps.log({ msg: 'metering: Buckets Garage cannot size, counted as empty', garageBuckets: unreadable });
    }
    return ok(new Map(answers.flatMap(({ row, bytes }): [string, number][] => (bytes.ok ? [[row.garage_bucket_id, bytes.value]] : []))));
}

async function meterHour(
    deps: MeteringDeps,
    start: Date,
    now: Date,
    sizes: ReadonlyMap<string, number>,
): Promise<Result<{ events: number; unattributed: number }, string>> {
    const end = new Date(start.getTime() + HOUR_MS);
    const answers = await Promise.all(
        [
            CPU_QUERY,
            MEMORY_QUERY,
            EGRESS_QUERY,
            COVERAGE_QUERY,
            JOB_START_QUERY,
            JOB_COMPLETION_QUERY,
            JOB_LAST_SEEN_QUERY,
            JOB_MEMORY_QUERY,
            JOB_CPU_QUERY,
            CPU_BURST_QUERY,
            JOB_CPU_BURST_QUERY,
            FUNCTION_REQUESTS_QUERY,
            FUNCTION_CPU_QUERY,
        ].map((query) => deps.prometheus(query, end)),
    );
    const [cpu, memory, egress, coverage, jobStarts, jobCompletions, jobLastSeen, jobMemory, jobCpu, cpuBurst, jobCpuBurst, functionRequests, functionCpuMs] = answers;
    const failed = answers.find((result) => !result.ok);
    if (failed !== undefined && !failed.ok) {
        return err(`Prometheus: ${failed.error}`);
    }
    if (coverage?.ok && coverage.value.length === 0) {
        if (now.getTime() - end.getTime() < NO_DATA_WAIT_MS) {
            return err('Prometheus has no samples at the end of the hour yet');
        }
        deps.log({ msg: 'metering: no Prometheus data for the hour; only Databases, Buckets and Mail metered', hour: start.toISOString() });
    }
    const databases = await deps.pool.query<{ id: string; project_id: string; memory_mb: number; storage_gb: number; tier: PostgresTier; created_at: Date; deleted_at: Date | null }>(
        // What is sized and runs is the Postgres server (decision 189), metered under its id, which is its first Database's.
        `select id, project_id, memory_mb, storage_gb, tier, created_at, deleted_at from postgres_servers
         where created_at < $2 and (deleted_at is null or deleted_at > $1)`,
        [start, end],
    );
    const bucketRows = await deps.pool.query<{ id: string; project_id: string; garage_bucket_id: string; created_at: Date; deleted_at: Date | null }>(
        `select id, project_id, garage_bucket_id, created_at, deleted_at from buckets
         where created_at < $2 and (deleted_at is null or deleted_at > $1)`,
        [start, end],
    );
    const buckets: MeteredBucket[] = bucketRows.rows.map((row) => ({
        id: row.id,
        projectId: row.project_id,
        bytes: sizes.get(row.garage_bucket_id) ?? 0,
        createdAt: row.created_at,
        deletedAt: row.deleted_at ?? undefined,
    }));
    const mail = await deps.pool.query<{ mail_domain_id: string; project_id: string; account_id: string; recipients: string; bytes: string }>(
        `select mail_domain_id, project_id, account_id, sum(recipients) as recipients, sum(size_bytes::bigint * recipients) as bytes from mail_message_accounts
         where created_at >= $1 and created_at < $2 and mail_domain_id is not null and project_id is not null
         group by mail_domain_id, project_id, account_id`,
        [start, end],
    );
    const projects = await deps.pool.query<{ id: string; account_id: string }>('select id, account_id from projects');
    const functions = await deps.pool.query<{ id: string; project_id: string }>('select id, project_id from functions');
    const { events, unattributed } = eventsForHour(start, {
        cpu: cpu?.ok ? cpu.value : [],
        cpuBurst: cpuBurst?.ok ? cpuBurst.value : [],
        memory: memory?.ok ? memory.value : [],
        egress: egress?.ok ? egress.value : [],
        functionRequests: functionRequests?.ok ? functionRequests.value : [],
        functionCpuMs: functionCpuMs?.ok ? functionCpuMs.value : [],
        projectOfFunction: new Map(functions.rows.map((row) => [row.id, row.project_id])),
        jobRuns: jobRunsOf(
            jobStarts?.ok ? jobStarts.value : [],
            jobCompletions?.ok ? jobCompletions.value : [],
            jobLastSeen?.ok ? jobLastSeen.value : [],
            jobMemory?.ok ? jobMemory.value : [],
            jobCpu?.ok ? jobCpu.value : [],
            jobCpuBurst?.ok ? jobCpuBurst.value : [],
        ),
        databases: databases.rows.map((row) => ({
            id: row.id,
            projectId: row.project_id,
            memoryMb: row.memory_mb,
            storageGb: row.storage_gb,
            tier: row.tier,
            createdAt: row.created_at,
            deletedAt: row.deleted_at ?? undefined,
        })),
        buckets,
        mail: mail.rows.map((row) => ({
            mailDomainId: row.mail_domain_id,
            projectId: row.project_id,
            accountId: row.account_id,
            recipients: Number(row.recipients),
            bytes: Number(row.bytes),
        })),
        accountOf: new Map(projects.rows.map((row) => [row.id, row.account_id])),
    });
    // One statement, so the events and the hour land together or not at all.
    await deps.pool.query(
        `with events as (
             insert into usage_events (account_id, project_id, resource_kind, resource_id, unit, quantity, interval_start, interval_end)
             select e.account_id, e.project_id, e.resource_kind, e.resource_id, e.unit, e.quantity, $2, $3
             from jsonb_to_recordset($1::jsonb) as e(account_id uuid, project_id uuid, resource_kind text, resource_id uuid, unit text, quantity numeric)
             on conflict (resource_id, unit, interval_start) do nothing
         )
         insert into metered_hours (hour) values ($2) on conflict do nothing`,
        [
            JSON.stringify(
                events.map((event) => ({
                    account_id: event.accountId,
                    project_id: event.projectId,
                    resource_kind: event.kind,
                    resource_id: event.resourceId,
                    unit: event.unit,
                    quantity: event.quantity,
                })),
            ),
            start,
            end,
        ],
    );
    return ok({ events: events.length, unattributed });
}
