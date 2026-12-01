import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { JOB_ID_LABEL, SERVICE_ID_LABEL, serviceSpecVersion } from '@openupstream/sdk';
import { createJob } from '../jobs/store.js';
import type { DeploymentStatus, KubeEvent, KubeJob, PodTimes } from '../kube.js';
import { err, ok } from '../result.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import {
    type DeployTimesDeps,
    deployMetrics,
    deployTimesPass,
    goDurationSeconds,
    imagePullSeconds,
    newPodsOf,
    runTimesOf,
    stepsOf,
} from './deploy-times.js';
import { preDeployRunName } from './pre-deploy.js';
import { createService, deleteService, listServiceRows, updateService } from './store.js';

const at = (seconds: number) => new Date(Date.UTC(2026, 10, 29, 12, 0, 0) + seconds * 1000);

test('Go durations as the kubelet writes them, in seconds', () => {
    assert.equal(goDurationSeconds('1.5s'), 1.5);
    assert.equal(goDurationSeconds('1m2.5s'), 62.5);
    assert.equal(goDurationSeconds('523ms'), 0.523);
    assert.equal(goDurationSeconds('1h0m0s'), 3600);
    assert.equal(goDurationSeconds('1.5'), undefined);
    assert.equal(goDurationSeconds('soon'), undefined);
});

test("the image pull is the kubelet's own figure, the wait for other pulls included, and 0 for an image the node has", () => {
    const pulled = (message: string): KubeEvent => ({ reason: 'Pulled', message });
    assert.equal(
        imagePullSeconds([
            { reason: 'Pulling', message: 'Pulling image "ghcr.io/acme/api@sha256:1"' },
            pulled('Successfully pulled image "ghcr.io/acme/api@sha256:1" in 1.2s (3.4s including waiting). Image size: 52012311 bytes.'),
        ]),
        3.4,
    );
    assert.equal(imagePullSeconds([pulled('Successfully pulled image "ghcr.io/acme/api@sha256:1" in 2.5s')]), 2.5);
    assert.equal(imagePullSeconds([pulled('Container image "ghcr.io/acme/api@sha256:1" already present on machine')]), 0);
    assert.equal(imagePullSeconds([{ reason: 'Started', message: 'Started container app' }]), undefined);
    assert.equal(imagePullSeconds([]), undefined);
});

test('the new pods are the ones created since the change, to the second, and not being deleted', () => {
    const pod = (name: string, createdAt: Date, terminating = false): PodTimes => ({
        name,
        createdAt,
        scheduledAt: undefined,
        startedAt: undefined,
        readyAt: undefined,
        terminating,
    });
    // Stored at 10.4 s: Kubernetes writes a pod created at 10.6 s as 10 s.
    const stored = at(10.4);
    const fresh = newPodsOf([pod('b', at(12)), pod('old', at(9)), pod('a', at(10)), pod('leaving', at(11), true)], stored);
    assert.deepEqual(
        fresh.map((p) => p.name),
        ['a', 'b'],
    );
});

test("a pre-deploy run's times: from its creation to its completion, or to its failure", () => {
    const run = (status: NonNullable<KubeJob['status']>): KubeJob => ({
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: { name: 'r', namespace: 'n', creationTimestamp: at(5) },
        status,
    });
    assert.deepEqual(runTimesOf(run({ completionTime: at(20) })), { startedAt: at(5), finishedAt: at(20) });
    assert.deepEqual(runTimesOf(run({ conditions: [{ type: 'Failed', status: 'True', lastTransitionTime: at(30) }] })), {
        startedAt: at(5),
        finishedAt: at(30),
    });
    assert.deepEqual(runTimesOf(undefined), { startedAt: undefined, finishedAt: undefined });
});

test("a deploy's steps add up to its whole time", () => {
    const times = {
        requestedAt: at(0),
        storedAt: at(1.5),
        preDeployStartedAt: at(4),
        preDeployFinishedAt: at(14),
        podsCreatedAt: at(40),
        scheduledAt: at(40),
        startedAt: at(52),
        readyAt: at(57),
        lastReadyAt: at(70),
        imagePullSeconds: 9.5,
        finishedAt: at(72),
    };
    const steps = stepsOf(times);
    assert.deepEqual(steps, {
        registry: 1.5,
        pre_deploy_wait: 2.5,
        pre_deploy_run: 10,
        operator: 26,
        scheduling: 0,
        image_pull: 9.5,
        container_start: 2.5,
        readiness: 5,
        more_replicas: 13,
        completion: 2,
    });
    assert.equal(
        Object.values(steps).reduce((sum, seconds) => sum + seconds, 0),
        72,
    );
});

test('a deploy without a pre-deploy Job or new pods has only the steps it had; none is below 0', () => {
    // A pod created 0.3 s after the change carries the second before it.
    assert.deepEqual(stepsOf({ requestedAt: at(0), storedAt: at(1.3), podsCreatedAt: at(1), finishedAt: at(3) }), {
        registry: 1.3,
        operator: 0,
        completion: 1.7,
    });
    assert.deepEqual(stepsOf({ requestedAt: at(0), storedAt: at(1), finishedAt: at(4) }), { registry: 1, completion: 3 });
    // A pre-deploy run deleted before it was read: the wait for the operator would take in the run, so it is left out.
    assert.deepEqual(stepsOf({ requestedAt: at(0), storedAt: at(1), preDeploy: true, podsCreatedAt: at(60), readyAt: at(62), startedAt: at(61), finishedAt: at(63) }), {
        registry: 1,
        readiness: 1,
        completion: 62,
    });
});

test('the histograms in Prometheus text: cumulative buckets per step, the whole time, the outcomes', () => {
    const metrics = deployMetrics();
    metrics.observe('running', { operator: 12, readiness: 0.2 }, { seconds: 40, preDeploy: false, newPods: true });
    metrics.observe('superseded');
    const text = metrics.render();
    assert.match(text, /^openupstream_service_deploys_total\{outcome="running"\} 1$/m);
    assert.match(text, /^openupstream_service_deploys_total\{outcome="superseded"\} 1$/m);
    assert.match(text, /^openupstream_service_deploys_total\{outcome="timed-out"\} 0$/m);
    assert.match(text, /^openupstream_service_deploy_step_seconds_bucket\{step="operator",le="10"\} 0$/m);
    assert.match(text, /^openupstream_service_deploy_step_seconds_bucket\{step="operator",le="15"\} 1$/m);
    assert.match(text, /^openupstream_service_deploy_step_seconds_bucket\{step="operator",le="\+Inf"\} 1$/m);
    assert.match(text, /^openupstream_service_deploy_step_seconds_sum\{step="readiness"\} 0.2$/m);
    assert.match(text, /^openupstream_service_deploy_step_seconds_count\{step="image_pull"\} 0$/m);
    assert.match(text, /^openupstream_service_deploy_seconds_bucket\{pre_deploy="false",new_pods="true",le="45"\} 1$/m);
    assert.match(text, /^openupstream_service_deploy_seconds_count\{pre_deploy="true",new_pods="true"\} 0$/m);
    assert.match(text, /^# TYPE openupstream_service_deploy_step_seconds histogram$/m);
    assert.ok(text.endsWith('\n'));
});

let db: TestDatabase;
const SITE = 'hetzner-fsn1';
const digest = (n: number) => `sha256:${String(n).repeat(64)}`;

before(async () => {
    db = await createTestDatabase();
});

after(async () => {
    await db.close();
});

async function project() {
    const account = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('Acme') returning id`);
    const created = await db.pool.query<{ id: string }>(`insert into projects (account_id, name) values ($1, $2) returning id`, [
        account.rows[0]?.id,
        `p-${randomBytes(4).toString('hex')}`,
    ]);
    return created.rows[0]?.id as string;
}

const record = (preDeployJobId?: string) => ({
    id: randomUUID(),
    name: `api-${randomBytes(3).toString('hex')}`,
    image: 'ghcr.io/acme/api:v1',
    imageDigest: digest(0),
    replicas: 1,
    memoryMb: 256,
    cpuMillicores: 250,
    cpuBurst: 2 as const,
    rollout: 'overlap' as const,
    port: 8080,
    homeSite: null,
    registryAuth: null,
    preDeployJobId,
});

/** A fake Kubernetes: Deployments, pods, events and runs as the test sets them. */
function cluster() {
    const deployments = new Map<string, DeploymentStatus>();
    const pods = new Map<string, PodTimes[]>();
    const events = new Map<string, KubeEvent[]>();
    const runs: KubeJob[] = [];
    let down = false;
    const kube: DeployTimesDeps['kube'] = {
        readDeployment: async (_namespace, name) => (down ? err('connection refused') : ok(deployments.get(name))),
        listPodTimes: async (_namespace, selector) => ok(pods.get(selector) ?? []),
        listPodEvents: async (_namespace, pod) => ok(events.get(pod) ?? []),
        listJobs: async (_namespace, selector) => ok(runs.filter((run) => `${JOB_ID_LABEL}=${run.metadata.labels?.[JOB_ID_LABEL]}` === selector)),
    };
    return { kube, deployments, pods, events, runs, setDown: (value: boolean) => (down = value) };
}

/** The Deployment of the Service as the operator applied its row now, fully rolled out. */
async function rolledOut(projectId: string, serviceId: string): Promise<DeploymentStatus> {
    const row = (await listServiceRows(db.pool, SITE, projectId)).find((candidate) => candidate.service.id === serviceId);
    assert.ok(row);
    return { replicas: 1, generation: 2, observedGeneration: 2, updatedReplicas: 1, availableReplicas: 1, allReplicas: 1, specVersion: serviceSpecVersion(row) };
}

interface DeployRow {
    outcome: string | null;
    requested_at: Date;
    stored_at: Date;
    pods_created_at: Date | null;
    ready_at: Date | null;
    image_pull_seconds: number | null;
    new_pods: number | null;
    pre_deploy_seq: string | null;
    pre_deploy_started_at: Date | null;
    pre_deploy_finished_at: Date | null;
    finished_at: Date | null;
    service_id: string | null;
}

const deploysOf = async (projectId: string): Promise<DeployRow[]> =>
    (await db.pool.query<DeployRow>('select * from service_deploys where project_id = $1 order by id', [projectId])).rows;

const passDeps = (kube: DeployTimesDeps['kube'], metrics = deployMetrics(), now = () => new Date()): DeployTimesDeps => ({
    pool: db.pool,
    kube,
    defaultSite: async () => SITE,
    metrics,
    log: () => undefined,
    now,
});

test('every stored change of a Service is a deploy with a row, from the time the request arrived; a change of nothing is none', async () => {
    const projectId = await project();
    const requestedAt = new Date(Date.now() - 1500);
    const created = await createService(db.pool, projectId, record(), requestedAt);
    assert.ok(created.ok);
    await updateService(db.pool, projectId, created.value.id, { replicas: 2 });
    await updateService(db.pool, projectId, created.value.id, {});
    const deploys = await deploysOf(projectId);
    assert.equal(deploys.length, 2);
    assert.deepEqual(deploys[0]?.requested_at, requestedAt);
    // Stored by the database's clock, which may differ from this process's by a little.
    assert.ok((deploys[0]?.stored_at.getTime() ?? 0) > requestedAt.getTime());
    assert.deepEqual(
        deploys.map((deploy) => [deploy.outcome, deploy.pre_deploy_seq]),
        [
            [null, null],
            [null, null],
        ],
    );
});

test('a deploy stays open until the Service runs on it, then gets its times from Kubernetes', async () => {
    const projectId = await project();
    const created = await createService(db.pool, projectId, record());
    assert.ok(created.ok);
    const id = created.value.id;
    const { kube, deployments, pods, events, setDown } = cluster();
    const metrics = deployMetrics();

    // No Deployment yet, then Kubernetes cannot be asked: open.
    await deployTimesPass(passDeps(kube, metrics));
    setDown(true);
    await deployTimesPass(passDeps(kube, metrics));
    setDown(false);
    assert.equal((await deploysOf(projectId))[0]?.outcome, null);

    // Applied, its new pod not available yet: the old pod is still the one counted.
    const storedAt = (await deploysOf(projectId))[0]?.stored_at as Date;
    const second = (offset: number) => new Date(Math.floor(storedAt.getTime() / 1000) * 1000 + offset * 1000);
    deployments.set(`svc-${id}`, { ...(await rolledOut(projectId, id)), allReplicas: 2 });
    await deployTimesPass(passDeps(kube, metrics));
    assert.equal((await deploysOf(projectId))[0]?.outcome, null);

    deployments.set(`svc-${id}`, await rolledOut(projectId, id));
    pods.set(`${SERVICE_ID_LABEL}=${id}`, [
        { name: 'p1', createdAt: second(20), scheduledAt: second(20), startedAt: second(31), readyAt: second(33), terminating: false },
        { name: 'old', createdAt: second(-600), scheduledAt: second(-600), startedAt: second(-590), readyAt: second(-588), terminating: true },
    ]);
    events.set('p1', [{ reason: 'Pulled', message: 'Successfully pulled image "x" in 8s (8s including waiting). Image size: 1 bytes.' }]);
    await deployTimesPass(passDeps(kube, metrics, () => second(35)));
    const [deploy] = await deploysOf(projectId);
    assert.equal(deploy?.outcome, 'running');
    assert.deepEqual([deploy?.pods_created_at, deploy?.ready_at, deploy?.finished_at], [second(20), second(33), second(35)]);
    assert.deepEqual([deploy?.image_pull_seconds, deploy?.new_pods], [8, 1]);
    const text = metrics.render();
    assert.match(text, /^openupstream_service_deploys_total\{outcome="running"\} 1$/m);
    assert.match(text, /^openupstream_service_deploy_step_seconds_sum\{step="image_pull"\} 8$/m);
    assert.match(text, /^openupstream_service_deploy_step_seconds_sum\{step="container_start"\} 3$/m);
    assert.match(text, /^openupstream_service_deploy_seconds_count\{pre_deploy="false",new_pods="true"\} 1$/m);

    // Closed once: a later pass observes nothing more.
    await deployTimesPass(passDeps(kube, metrics));
    assert.match(metrics.render(), /^openupstream_service_deploys_total\{outcome="running"\} 1$/m);
});

test('a deploy a newer one replaced is superseded, one of a deleted Service deleted, one running after an hour timed out', async () => {
    const projectId = await project();
    const first = await createService(db.pool, projectId, record());
    const second = await createService(db.pool, projectId, record());
    const third = await createService(db.pool, projectId, record());
    assert.ok(first.ok && second.ok && third.ok);
    await updateService(db.pool, projectId, first.value.id, { imageDigest: digest(1) });
    assert.equal(await deleteService(db.pool, projectId, second.value.id), 'deleted');
    await db.pool.query(`update service_deploys set requested_at = now() - interval '61 minutes' where service_id = $1`, [third.value.id]);
    const metrics = deployMetrics();
    await deployTimesPass(passDeps(cluster().kube, metrics));
    const deploys = await deploysOf(projectId);
    assert.deepEqual(
        deploys.map((deploy) => [deploy.service_id, deploy.outcome]),
        [
            [first.value.id, 'superseded'],
            [null, 'deleted'],
            [third.value.id, 'timed-out'],
            [first.value.id, null],
        ],
    );
    assert.ok(deploys.slice(0, 3).every((deploy) => deploy.finished_at !== null));
    const text = metrics.render();
    for (const outcome of ['superseded', 'deleted', 'timed-out']) {
        assert.match(text, new RegExp(`^openupstream_service_deploys_total\\{outcome="${outcome}"\\} 1$`, 'm'));
    }
});

test("a deploy with a pre-deploy Job waits for its run and records it; a failed run ends it", async () => {
    const projectId = await project();
    const jobId = randomUUID();
    const job = await createJob(db.pool, projectId, {
        id: jobId,
        name: 'migrate',
        image: 'ghcr.io/acme/api:v1',
        imageDigest: digest(0),
        command: ['node', 'migrate.js'],
        args: null,
        memoryMb: 256,
        cpuMillicores: 250,
        cpuBurst: 2 as const,
        timeoutSeconds: 600,
        schedule: null,
        timeZone: null,
        homeSite: null,
        registryAuth: null,
    });
    assert.ok(job.ok);
    const created = await createService(db.pool, projectId, record(jobId));
    assert.ok(created.ok);
    const id = created.value.id;
    const { kube, deployments, runs } = cluster();
    const metrics = deployMetrics();
    const [opened] = await deploysOf(projectId);
    assert.equal(opened?.pre_deploy_seq, '1');

    // Pending: nothing to read yet, even with a Deployment that looks done.
    deployments.set(`svc-${id}`, await rolledOut(projectId, id));
    await deployTimesPass(passDeps(kube, metrics));
    assert.equal((await deploysOf(projectId))[0]?.outcome, null);

    const run = (seq: number, finished: 'Complete' | 'Failed'): KubeJob => ({
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: { name: preDeployRunName(jobId, id, seq), namespace: 'n', labels: { [JOB_ID_LABEL]: jobId }, creationTimestamp: at(3) },
        status: { conditions: [{ type: finished, status: 'True', lastTransitionTime: at(13) }] },
    });
    runs.push(run(1, 'Complete'));
    await db.pool.query(`update services set pre_deploy_state = 'succeeded' where id = $1`, [id]);
    await deployTimesPass(passDeps(kube, metrics));
    const [done] = await deploysOf(projectId);
    assert.deepEqual([done?.outcome, done?.pre_deploy_started_at, done?.pre_deploy_finished_at, done?.new_pods], ['running', at(3), at(13), 0]);
    assert.match(metrics.render(), /^openupstream_service_deploy_step_seconds_sum\{step="pre_deploy_run"\} 10$/m);
    assert.match(metrics.render(), /^openupstream_service_deploy_seconds_count\{pre_deploy="true",new_pods="false"\} 1$/m);

    await updateService(db.pool, projectId, id, { imageDigest: digest(2) });
    runs.push(run(2, 'Failed'));
    await db.pool.query(`update services set pre_deploy_state = 'failed' where id = $1`, [id]);
    await deployTimesPass(passDeps(kube, metrics));
    const failed = (await deploysOf(projectId))[1];
    assert.deepEqual([failed?.outcome, failed?.pre_deploy_seq, failed?.pre_deploy_finished_at], ['pre-deploy-failed', '2', at(13)]);
    assert.match(metrics.render(), /^openupstream_service_deploys_total\{outcome="pre-deploy-failed"\} 1$/m);
});
