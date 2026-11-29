/**
 * How long each deploy of a Service takes, step by step (ARCHITECTURE.md,
 * decision 177), so that we can see where a deploy's time goes and make it
 * faster.
 *
 * Every stored change of a Service is a deploy and gets a row in
 * `service_deploys` in the statement that stores it (./store.ts). This
 * pass, every 3 s on one replica, closes each open row: once the Service
 * is `running` on the change, it reads the steps from the timestamps
 * Kubernetes keeps anyway (the pre-deploy run's, the new pods' creation,
 * scheduling, container start and Ready, the kubelet's image pull), so
 * they are as exact as Kubernetes' seconds, not the pass's 3 s. Only the
 * end is the pass's own observation, as `oup service deploy` sees it.
 * The times go into the row, kept after the Service is gone, and into
 * histograms on the control plane's metrics port (src/metrics.ts).
 *
 * A deploy that a newer one replaced is `superseded`, one whose
 * pre-deploy run failed `pre-deploy-failed`, one of a deleted Service
 * `deleted`, and one not running after an hour `timed-out`: those are
 * counted, but their steps are not.
 */
import { JOB_ID_LABEL, SERVICE_ID_LABEL, type ServiceRow, type Site, projectNamespace, serviceObjectName, serviceSpecVersion } from '@openupstream/sdk';
import type pg from 'pg';
import { type ControlPlaneKube, type KubeEvent, type KubeJob, type PodTimes, serviceStateOf } from '../kube.js';
import { preDeployRunName } from './pre-deploy.js';
import { listServiceRows } from './store.js';

/**
 * A deploy's steps, in order; together they make up its whole time.
 * - registry: the API request resolving the tag at the registry, until the change is stored
 * - pre_deploy_wait: until the pre-deploy run is started (the pre-deploy pass, and the Jobs operator applying the Job)
 * - pre_deploy_run: the pre-deploy run itself
 * - operator: until the first new pod exists (the Services operator's next pass applying the Deployment)
 * - scheduling: until the first new pod has a node
 * - image_pull: the kubelet pulling the image for it, 0 when the node had it
 * - container_start: the rest until its containers run (the gVisor sandbox, the container itself)
 * - readiness: until it is Ready (the readiness probe; 0 for a worker, which has none)
 * - more_replicas: from the first new pod Ready to the last
 * - completion: until the deploy is seen done (a worker's 10 s, old pods leaving, the pass's 3 s)
 */
export const DEPLOY_STEPS = [
    'registry',
    'pre_deploy_wait',
    'pre_deploy_run',
    'operator',
    'scheduling',
    'image_pull',
    'container_start',
    'readiness',
    'more_replicas',
    'completion',
] as const;
export type DeployStep = (typeof DEPLOY_STEPS)[number];

/** A deploy's timestamps; undefined for a step it did not have (no pre-deploy Job, no new pods). */
export interface DeployTimes {
    readonly requestedAt: Date;
    readonly storedAt: Date;
    /** Whether it waited for a pre-deploy run, whose times may be unknown when the run was deleted. */
    readonly preDeploy?: boolean | undefined;
    readonly preDeployStartedAt?: Date | undefined;
    readonly preDeployFinishedAt?: Date | undefined;
    /** When the first new pod was created; the next three are that pod's. */
    readonly podsCreatedAt?: Date | undefined;
    readonly scheduledAt?: Date | undefined;
    readonly startedAt?: Date | undefined;
    readonly readyAt?: Date | undefined;
    /** When the last new pod became Ready. */
    readonly lastReadyAt?: Date | undefined;
    readonly imagePullSeconds?: number | undefined;
    readonly finishedAt: Date;
}

/**
 * Seconds from `from` to `to`, undefined unless both are known. Never
 * below 0: Kubernetes keeps whole seconds, so a pod created 0.4 s after
 * the change was stored can carry the second before it.
 */
const between = (from: Date | undefined, to: Date | undefined): number | undefined =>
    from === undefined || to === undefined ? undefined : Math.max(0, (to.getTime() - from.getTime()) / 1000);

/** The seconds of each step a deploy had. */
export const stepsOf = (times: DeployTimes): Partial<Record<DeployStep, number>> => {
    const ready = times.preDeployFinishedAt ?? times.storedAt;
    const containerStart = between(times.scheduledAt, times.startedAt);
    const steps: Record<DeployStep, number | undefined> = {
        registry: between(times.requestedAt, times.storedAt),
        pre_deploy_wait: between(times.storedAt, times.preDeployStartedAt),
        pre_deploy_run: between(times.preDeployStartedAt, times.preDeployFinishedAt),
        // With a pre-deploy run whose end is unknown (it was deleted), the wait for the operator is too.
        operator: times.preDeploy === true && times.preDeployFinishedAt === undefined ? undefined : between(ready, times.podsCreatedAt),
        scheduling: between(times.podsCreatedAt, times.scheduledAt),
        image_pull: times.imagePullSeconds,
        container_start: containerStart === undefined ? undefined : Math.max(0, containerStart - (times.imagePullSeconds ?? 0)),
        readiness: between(times.startedAt, times.readyAt),
        more_replicas: between(times.readyAt, times.lastReadyAt),
        completion: between(times.lastReadyAt ?? ready, times.finishedAt),
    };
    return Object.fromEntries(Object.entries(steps).filter(([, seconds]) => seconds !== undefined));
};

const GO_UNITS: Readonly<Record<string, number>> = { h: 3600, m: 60, s: 1, ms: 1e-3, us: 1e-6, µs: 1e-6, ns: 1e-9 };

/** A Go duration such as `1m2.5s` or `523.4ms` in seconds; undefined when it is none. */
export const goDurationSeconds = (text: string): number | undefined => {
    const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(ms|us|µs|ns|h|m|s)/g)];
    const whole = parts.map((part) => part[0]).join('');
    return parts.length === 0 || whole !== text ? undefined : parts.reduce((sum, part) => sum + Number(part[1]) * (GO_UNITS[part[2] as string] ?? 0), 0);
};

/**
 * How long the pod waited for its image, from the kubelet's `Pulled`
 * event: `Successfully pulled image "…" in 1.2s (3.4s including waiting).
 * …` gives 3.4 (the kubelet pulls one image at a time, so the wait for
 * another pod's pull counts), an older kubelet's `… in 1.2s` gives 1.2,
 * and `Container image "…" already present on machine` 0; undefined
 * without such an event.
 */
export const imagePullSeconds = (events: readonly KubeEvent[]): number | undefined => {
    const pulled = events.filter((event) => event.reason === 'Pulled');
    const seconds = pulled.map((event) => {
        if (event.message.includes('already present on machine')) {
            return 0;
        }
        const duration = /\((\S+) including waiting\)/.exec(event.message)?.[1] ?? /" in (\S+?)\.?(?: |$)/.exec(event.message)?.[1];
        return duration === undefined ? undefined : goDurationSeconds(duration);
    });
    const known = seconds.filter((value) => value !== undefined);
    return known.length === 0 ? undefined : Math.max(...known);
};

/** The pods of the deploy stored at `storedAt`: created since (to Kubernetes' second), and not being deleted. */
export const newPodsOf = (pods: readonly PodTimes[], storedAt: Date): PodTimes[] => {
    const since = Math.floor(storedAt.getTime() / 1000) * 1000;
    return pods.filter((pod) => !pod.terminating && pod.createdAt.getTime() >= since).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
};

/** When the pre-deploy run started (it was created) and ended; undefined when it is gone or not ended. */
export const runTimesOf = (run: KubeJob | undefined): { readonly startedAt: Date | undefined; readonly finishedAt: Date | undefined } => {
    const ended = run?.status?.conditions?.find((condition) => (condition.type === 'Complete' || condition.type === 'Failed') && condition.status === 'True');
    const finished = run?.status?.completionTime ?? ended?.lastTransitionTime;
    return {
        startedAt: run?.metadata.creationTimestamp === undefined ? undefined : new Date(run.metadata.creationTimestamp),
        finishedAt: finished === undefined ? undefined : new Date(finished),
    };
};

export type DeployOutcome = 'running' | 'superseded' | 'pre-deploy-failed' | 'timed-out' | 'deleted';
const OUTCOMES: readonly DeployOutcome[] = ['running', 'superseded', 'pre-deploy-failed', 'timed-out', 'deleted'];

/** Upper bounds in seconds: a step takes from below a second (scheduling) to an hour (a pre-deploy run). */
export const DEPLOY_BUCKETS: readonly number[] = [0.5, 1, 2, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 300, 600, 1800, 3600];

interface Histogram {
    readonly counts: number[];
    sum: number;
    count: number;
}

/**
 * The deploy histograms of this replica, in Prometheus' text format. Only
 * the replica that holds the pass's lock observes a deploy, so summing over
 * both replicas counts each once; a restart starts from 0, which
 * Prometheus' `rate` and `increase` take as a counter reset.
 */
export interface DeployMetrics {
    /** A closed deploy: its outcome, and for one that is running its steps and whole time. */
    observe(outcome: DeployOutcome, steps?: Partial<Record<DeployStep, number>>, total?: DeployTotal): void;
    render(): string;
}

/** A running deploy's whole time, and what it had: a pre-deploy Job, new pods (not for a change of nothing, or fewer replicas). */
export interface DeployTotal {
    readonly seconds: number;
    readonly preDeploy: boolean;
    readonly newPods: boolean;
}

export function deployMetrics(): DeployMetrics {
    const histogram = (): Histogram => ({ counts: DEPLOY_BUCKETS.map(() => 0), sum: 0, count: 0 });
    const add = (into: Histogram, seconds: number) => {
        DEPLOY_BUCKETS.forEach((bound, i) => {
            if (seconds <= bound) {
                into.counts[i] = (into.counts[i] ?? 0) + 1;
            }
        });
        into.sum += seconds;
        into.count += 1;
    };
    const steps = new Map<DeployStep, Histogram>(DEPLOY_STEPS.map((step) => [step, histogram()]));
    const totalLabels = (total: Pick<DeployTotal, 'preDeploy' | 'newPods'>) => `pre_deploy="${total.preDeploy}",new_pods="${total.newPods}"`;
    const totals = new Map<string, Histogram>(
        [false, true].flatMap((preDeploy) => [false, true].map((newPods) => [totalLabels({ preDeploy, newPods }), histogram()] as const)),
    );
    const outcomes = new Map<DeployOutcome, number>(OUTCOMES.map((outcome) => [outcome, 0]));
    const lines = (name: string, labels: string, h: Histogram) => [
        ...DEPLOY_BUCKETS.map((bound, i) => `${name}_bucket{${labels},le="${bound}"} ${h.counts[i]}`),
        `${name}_bucket{${labels},le="+Inf"} ${h.count}`,
        `${name}_sum{${labels}} ${h.sum}`,
        `${name}_count{${labels}} ${h.count}`,
    ];
    return {
        observe: (outcome, observed, total) => {
            outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
            for (const [step, seconds] of Object.entries(observed ?? {}) as [DeployStep, number][]) {
                const into = steps.get(step);
                if (into !== undefined) {
                    add(into, seconds);
                }
            }
            const into = total === undefined ? undefined : totals.get(totalLabels(total));
            if (total !== undefined && into !== undefined) {
                add(into, total.seconds);
            }
        },
        render: () =>
            [
                "# HELP openupstream_service_deploys_total Deploys of customers' Services by how they ended (decision 177).",
                '# TYPE openupstream_service_deploys_total counter',
                ...OUTCOMES.map((outcome) => `openupstream_service_deploys_total{outcome="${outcome}"} ${outcomes.get(outcome) ?? 0}`),
                '# HELP openupstream_service_deploy_seconds Whole time of a deploy that ended running, from the API request, by whether it had a pre-deploy Job and started new pods.',
                '# TYPE openupstream_service_deploy_seconds histogram',
                ...[...totals].flatMap(([labels, h]) => lines('openupstream_service_deploy_seconds', labels, h)),
                '# HELP openupstream_service_deploy_step_seconds Time of each step of a deploy that ended running.',
                '# TYPE openupstream_service_deploy_step_seconds histogram',
                ...[...steps].flatMap(([step, h]) => lines('openupstream_service_deploy_step_seconds', `step="${step}"`, h)),
                '',
            ].join('\n'),
    };
}

export interface DeployTimesDeps {
    readonly pool: pg.Pool;
    readonly kube: Pick<ControlPlaneKube, 'readDeployment' | 'listPodTimes' | 'listPodEvents' | 'listJobs'>;
    /** Where a Service without a Site of its own runs; undefined when the Sites cannot be read now. */
    readonly defaultSite: () => Promise<Site | undefined>;
    readonly metrics: DeployMetrics;
    readonly log: (entry: Record<string, unknown>) => void;
    /** The pass's clock: when it sees a deploy done. */
    readonly now?: () => Date;
}

interface OpenDeploy {
    id: string;
    service_id: string;
    project_id: string;
    requested_at: Date;
    stored_at: Date;
    pre_deploy_seq: string | null;
    pre_deploy_job_id: string | null;
    pre_deploy_state: 'pending' | 'running' | 'succeeded' | 'failed' | null;
}

/** How long a deploy may take before it counts as timed out: past a pre-deploy run's default timeout. */
const DEPLOY_TIMEOUT = '1 hour';

/** Writes a deploy's times and outcome, unless it was closed meanwhile; whether it wrote. */
const close = async (pool: pg.Pool, id: string, outcome: DeployOutcome, times: Partial<DeployTimes>, newPods?: number): Promise<boolean> => {
    const { rowCount } = await pool.query(
        `update service_deploys set outcome = $2, pre_deploy_started_at = $3, pre_deploy_finished_at = $4, pods_created_at = $5, scheduled_at = $6,
                started_at = $7, ready_at = $8, last_ready_at = $9, image_pull_seconds = $10, new_pods = $11, finished_at = coalesce($12, now())
         where id = $1 and outcome is null`,
        [
            id,
            outcome,
            times.preDeployStartedAt ?? null,
            times.preDeployFinishedAt ?? null,
            times.podsCreatedAt ?? null,
            times.scheduledAt ?? null,
            times.startedAt ?? null,
            times.readyAt ?? null,
            times.lastReadyAt ?? null,
            times.imagePullSeconds ?? null,
            newPods ?? null,
            times.finishedAt ?? null,
        ],
    );
    return rowCount === 1;
};

/** One open deploy's step: closes it once it ended, else leaves it for the next pass. Errors of Kubernetes leave it too. */
async function step(deps: DeployTimesDeps, wanted: ReadonlyMap<string, ServiceRow>, open: OpenDeploy): Promise<void> {
    const namespace = projectNamespace(open.project_id);
    const preDeploy =
        open.pre_deploy_seq === null || open.pre_deploy_job_id === null
            ? undefined
            : { jobId: open.pre_deploy_job_id, name: preDeployRunName(open.pre_deploy_job_id, open.service_id, open.pre_deploy_seq) };
    if (preDeploy !== undefined && (open.pre_deploy_state === 'pending' || open.pre_deploy_state === 'running')) {
        return;
    }
    const runs = preDeploy === undefined ? undefined : await deps.kube.listJobs(namespace, `${JOB_ID_LABEL}=${preDeploy.jobId}`);
    if (runs !== undefined && !runs.ok) {
        deps.log({ msg: 'deploy times: cannot read the pre-deploy run', service: open.service_id, error: runs.error });
        return;
    }
    const run = runTimesOf(runs?.value.find((candidate) => candidate.metadata.name === preDeploy?.name));
    const preDeployTimes = preDeploy === undefined ? {} : { preDeployStartedAt: run.startedAt, preDeployFinishedAt: run.finishedAt };
    if (preDeploy !== undefined && open.pre_deploy_state === 'failed') {
        if (await close(deps.pool, open.id, 'pre-deploy-failed', preDeployTimes)) {
            deps.metrics.observe('pre-deploy-failed');
        }
        return;
    }
    const row = wanted.get(open.service_id);
    const deployment = await deps.kube.readDeployment(namespace, serviceObjectName({ id: open.service_id }));
    if (!deployment.ok) {
        deps.log({ msg: 'deploy times: cannot read the Deployment', service: open.service_id, error: deployment.error });
        return;
    }
    if (row === undefined || serviceStateOf(deployment.value, serviceSpecVersion(row)) !== 'running') {
        return;
    }
    const finishedAt = (deps.now ?? (() => new Date()))();
    const pods = await deps.kube.listPodTimes(namespace, `${SERVICE_ID_LABEL}=${open.service_id}`);
    if (!pods.ok) {
        deps.log({ msg: 'deploy times: cannot read the pods', service: open.service_id, error: pods.error });
        return;
    }
    const fresh = newPodsOf(pods.value, open.stored_at);
    const first = fresh[0];
    const events = first === undefined ? undefined : await deps.kube.listPodEvents(namespace, first.name);
    if (events !== undefined && !events.ok) {
        deps.log({ msg: 'deploy times: cannot read the pod events', service: open.service_id, error: events.error });
    }
    const readyTimes = fresh.flatMap((pod) => (pod.readyAt === undefined ? [] : [pod.readyAt.getTime()]));
    const times: DeployTimes = {
        requestedAt: open.requested_at,
        storedAt: open.stored_at,
        preDeploy: preDeploy !== undefined,
        ...preDeployTimes,
        podsCreatedAt: first?.createdAt,
        scheduledAt: first?.scheduledAt,
        startedAt: first?.startedAt,
        readyAt: first?.readyAt,
        lastReadyAt: readyTimes.length === 0 ? undefined : new Date(Math.max(...readyTimes)),
        imagePullSeconds: events?.ok === true ? imagePullSeconds(events.value) : undefined,
        finishedAt,
    };
    if (await close(deps.pool, open.id, 'running', times, fresh.length)) {
        const steps = stepsOf(times);
        deps.metrics.observe('running', steps, {
            seconds: between(times.requestedAt, finishedAt) ?? 0,
            preDeploy: preDeploy !== undefined,
            newPods: fresh.length > 0,
        });
        deps.log({ msg: 'deploy times', service: open.service_id, newPods: fresh.length, steps });
    }
}

/** One pass over the open deploys: closes the ones that ended, each with its outcome. */
export async function deployTimesPass(deps: DeployTimesDeps): Promise<void> {
    // A deploy never reaches `running` once its Service is gone or a newer deploy replaced it.
    const ended = await deps.pool.query<{ outcome: DeployOutcome }>(
        `update service_deploys d
         set outcome = case when d.service_id is null then 'deleted'
                            when exists (select 1 from service_deploys n where n.service_id = d.service_id and n.id > d.id) then 'superseded'
                            else 'timed-out' end,
             finished_at = now()
         where d.outcome is null
           and (d.service_id is null
                or exists (select 1 from service_deploys n where n.service_id = d.service_id and n.id > d.id)
                or d.requested_at < now() - interval '${DEPLOY_TIMEOUT}')
         returning outcome`,
    );
    for (const { outcome } of ended.rows) {
        deps.metrics.observe(outcome);
    }
    const { rows } = await deps.pool.query<OpenDeploy>(
        `select d.id, d.service_id, s.project_id, d.requested_at, d.stored_at, d.pre_deploy_seq, s.pre_deploy_job_id, s.pre_deploy_state
         from service_deploys d join services s on s.id = d.service_id join projects p on p.id = s.project_id
         where d.outcome is null and p.deleted_at is null
         order by d.id`,
    );
    if (rows.length === 0) {
        return;
    }
    const site = await deps.defaultSite();
    if (site === undefined) {
        return;
    }
    const projects = [...new Set(rows.map((row) => row.project_id))];
    const wanted = new Map(
        (await Promise.all(projects.map((projectId) => listServiceRows(deps.pool, site, projectId)))).flat().map((row) => [row.service.id, row] as const),
    );
    for (const open of rows) {
        await step(deps, wanted, open).catch((error: unknown) =>
            deps.log({ msg: 'deploy times: step failed', service: open.service_id, error: error instanceof Error ? error.message : String(error) }),
        );
    }
}
