/**
 * A Service's pre-deploy Job (ARCHITECTURE.md, decision 173; ADR-0014):
 * the Job the platform runs, and waits for, before each rollout of the
 * Service, so a schema change and the grants to the Service's role have
 * run before the new pods ask their first query.
 *
 * Every deploy of a Service that names one (created, changed, its tag
 * resolved again) sets it `pending` in the statement that stores the
 * change (./store.ts), and the Services operator leaves the Service's
 * objects as they are while it is `pending`, `running` or `failed`. This
 * pass starts the run once the Job is ready and the Service's own roles
 * are there in their Databases (databases/readiness.ts), so the run can
 * grant them what the Service needs, then reads its outcome:
 * `succeeded` lets the rollout go; `failed` holds it until the next
 * deploy. A deploy counts its number (`pre_deploy_seq`), which is in the
 * run's name, so a pass crossing a newer deploy changes nothing.
 */
import { JOB_ID_LABEL, type Site, jobObjectName, projectNamespace } from '@openupstream/sdk';
import type pg from 'pg';
import { listJobRows, wantedJobVersion } from '../jobs/store.js';
import { runManifest, runName, runOf } from '../jobs/runs.js';
import { type ControlPlaneKube, jobStateOf } from '../kube.js';

export interface PreDeployDeps {
    readonly pool: pg.Pool;
    readonly kube: ControlPlaneKube;
    /** Where a Job without a Site of its own runs; undefined when the Sites cannot be read now. */
    readonly defaultSite: () => Promise<Site | undefined>;
    readonly log: (entry: Record<string, unknown>) => void;
}

interface Waiting {
    id: string;
    project_id: string;
    job_id: string;
    state: 'pending' | 'running';
    seq: string;
    /** Whether its Account has a Hold: no run is started for it, as none is through the API (402). */
    on_hold: boolean;
    /** Whether a role of the Service's own is not ready in a Database it names: a run now could not grant it anything. */
    awaits_role: boolean;
}

/**
 * The name of the run of a Service's deploy number `seq`: one per Service
 * and deploy, so starting it twice is starting it once, and two Services
 * that name one Job, or a Service created again under its name, never
 * find each other's run. The suffix is the start of the Service's id and
 * the number in base 36, within the 16 characters a run's suffix has.
 */
export const preDeployRunName = (jobId: string, serviceId: string, seq: number | string): string =>
    runName(jobId, `p${serviceId.replaceAll('-', '').slice(0, 8)}${Number(seq).toString(36)}`);

/** Stores the outcome, unless a newer deploy has started meanwhile. */
const record = (pool: pg.Pool, waiting: Waiting, state: 'running' | 'succeeded' | 'failed', run: string) =>
    pool.query('update services set pre_deploy_state = $3, pre_deploy_run = $4 where id = $1 and pre_deploy_seq = $2 and pre_deploy_state = $5', [
        waiting.id,
        waiting.seq,
        state,
        run,
        waiting.state,
    ]);

/** One Service's step: starts its run, or reads how it went. Errors of Kubernetes leave it for the next pass. */
async function step(deps: PreDeployDeps, site: Site, waiting: Waiting): Promise<void> {
    const namespace = projectNamespace(waiting.project_id);
    const name = preDeployRunName(waiting.job_id, waiting.id, waiting.seq);
    if (waiting.state === 'pending') {
        // Waits until the Hold is lifted; the Service runs what it ran before.
        if (waiting.on_hold || waiting.awaits_role) {
            return;
        }
        const cronJob = await deps.kube.readCronJob(namespace, jobObjectName({ id: waiting.job_id }));
        if (!cronJob.ok) {
            deps.log({ msg: 'pre-deploy: cannot read the CronJob', service: waiting.id, error: cronJob.error });
            return;
        }
        const wanted = (await listJobRows(deps.pool, site, waiting.project_id)).find((row) => row.job.id === waiting.job_id);
        // Started from an older template, the run would not be what the Job says now: a deploy script deploys
        // the Job right before the Service, and the run waits for that to arrive.
        if (cronJob.value === undefined || wanted === undefined || jobStateOf(cronJob.value, wantedJobVersion(wanted)) !== 'ready') {
            return;
        }
        const manifest = runManifest(waiting.project_id, waiting.job_id, cronJob.value, {}, name);
        if (manifest === undefined) {
            deps.log({ msg: 'pre-deploy: the CronJob has no container to copy', service: waiting.id, job: waiting.job_id });
            return;
        }
        const created = await deps.kube.createJob(manifest);
        if (!created.ok) {
            deps.log({ msg: 'pre-deploy: cannot start the run', service: waiting.id, error: created.error });
            return;
        }
        await record(deps.pool, waiting, 'running', name);
        return;
    }
    const runs = await deps.kube.listJobs(namespace, `${JOB_ID_LABEL}=${waiting.job_id}`);
    if (!runs.ok) {
        deps.log({ msg: 'pre-deploy: cannot read the run', service: waiting.id, error: runs.error });
        return;
    }
    const run = runs.value.find((candidate) => candidate.metadata.name === name);
    // Gone before it finished (stopped with `oup job stop`): nothing says the SQL ran, so nothing rolls out.
    const outcome = run === undefined ? 'failed' : runOf(run).state;
    if (outcome === 'succeeded' || outcome === 'failed') {
        await record(deps.pool, waiting, outcome, name);
        deps.log({ msg: `pre-deploy ${outcome}`, service: waiting.id, run: name });
    }
}

/** One pass over the Services of live Projects whose rollout waits for its pre-deploy Job. */
export async function preDeployPass(deps: PreDeployDeps, serviceId?: string): Promise<void> {
    const { rows } = await deps.pool.query<Waiting>(
        `select s.id, s.project_id, s.pre_deploy_job_id as job_id, s.pre_deploy_state as state, s.pre_deploy_seq as seq,
                exists (select 1 from account_holds h where h.account_id = p.account_id) as on_hold,
                exists (select 1 from jsonb_array_elements(s.databases) x(e)
                        join databases d on d.id = (x.e->>'id')::uuid and d.deleted_at is null
                        where x.e->>'access' = 'own'
                          and not exists (select 1 from definition_roles r
                                          where r.database_id = d.id and r.service_id = s.id and r.active and r.ready_at is not null)) as awaits_role
         from services s join projects p on p.id = s.project_id
         where p.deleted_at is null and s.pre_deploy_job_id is not null and s.pre_deploy_state in ('pending', 'running')
           and ($1::uuid is null or s.id = $1)
         order by s.id`,
        [serviceId ?? null],
    );
    if (rows.length === 0) {
        return;
    }
    const site = await deps.defaultSite();
    if (site === undefined) {
        return;
    }
    for (const waiting of rows) {
        await step(deps, site, waiting).catch((error: unknown) =>
            deps.log({ msg: 'pre-deploy: step failed', service: waiting.id, error: error instanceof Error ? error.message : String(error) }),
        );
    }
}
