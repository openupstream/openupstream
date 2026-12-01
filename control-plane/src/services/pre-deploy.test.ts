import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { jobSpecVersion } from '@openupstream/sdk';
import { liftHold, placeHold } from '../accounts/store.js';
import { createJob, deleteJob, listJobRows } from '../jobs/store.js';
import type { ControlPlaneKube, CronJobStatus, KubeJob } from '../kube.js';
import { err, ok } from '../result.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { preDeployPass, preDeployRunName } from './pre-deploy.js';
import { createService, getService, listServiceRows, updateService } from './store.js';
import { createDatabase } from '../databases/store.js';
import { syncDefinitionRoles } from '../databases/definition-roles.js';

let db: TestDatabase;
const SITE = 'hetzner-fsn1';
const digest = `sha256:${'0'.repeat(64)}`;

before(async () => {
    db = await createTestDatabase();
});

after(async () => {
    await db.close();
});

/** A Project with a Job `migrate` and what a Service that names it needs. */
async function setup() {
    const account = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('Acme') returning id`);
    const project = await db.pool.query<{ id: string }>(`insert into projects (account_id, name) values ($1, $2) returning id`, [
        account.rows[0]?.id,
        `p-${randomBytes(4).toString('hex')}`,
    ]);
    const projectId = project.rows[0]?.id as string;
    const jobId = randomUUID();
    const job = await createJob(db.pool, projectId, {
        id: jobId,
        name: 'migrate',
        image: 'ghcr.io/acme/api:v1',
        imageDigest: digest,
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
    const service = (preDeployJobId: string | undefined, name = 'api') => ({
        id: randomUUID(),
        name,
        image: 'ghcr.io/acme/api:v1',
        imageDigest: digest,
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
    return { projectId, jobId, service };
}

/** A fake Kubernetes with the Job's CronJob and the runs started from it. */
function cluster(projectId: string, jobId: string) {
    const runs = new Map<string, KubeJob>();
    let cronJob: CronJobStatus | undefined;
    let down = false;
    const refuse = async () => err('not in this test');
    const kube = {
        readCronJob: async () => (down ? err('connection refused') : ok(cronJob)),
        createJob: async (manifest: KubeJob) => {
            if (down) {
                return err('connection refused');
            }
            if (runs.has(manifest.metadata.name)) {
                return ok('exists' as const);
            }
            runs.set(manifest.metadata.name, manifest);
            return ok(manifest);
        },
        listJobs: async () => (down ? err('connection refused') : ok([...runs.values()])),
        readDeployment: refuse,
    } as unknown as ControlPlaneKube;
    const template = { spec: { template: { spec: { containers: [{ name: 'app', image: 'x' }] } } } };
    return {
        kube,
        runs,
        /** The Jobs operator has applied the Job as its row is now. */
        ready: async () => {
            const row = (await listJobRows(db.pool, SITE, projectId)).find((candidate) => candidate.job.id === jobId);
            assert.ok(row);
            cronJob = { specVersion: jobSpecVersion(row), uid: 'cron-uid', jobTemplate: template };
        },
        stale: () => {
            cronJob = { specVersion: 'an older spec', uid: 'cron-uid', jobTemplate: template };
        },
        finish: (name: string, type: 'Complete' | 'Failed') => {
            const run = runs.get(name);
            assert.ok(run, `no run ${name}`);
            runs.set(name, { ...run, status: { conditions: [{ type, status: 'True', reason: type === 'Failed' ? 'BackoffLimitExceeded' : 'Completed' }] } });
        },
        setDown: (value: boolean) => {
            down = value;
        },
    };
}

const logs: Record<string, unknown>[] = [];
const deps = (kube: ControlPlaneKube) => ({ pool: db.pool, kube, defaultSite: async () => SITE, log: (entry: Record<string, unknown>) => logs.push(entry) });
const held = async (projectId: string, id: string) => (await listServiceRows(db.pool, SITE, projectId)).find((row) => row.service.id === id)?.held === true;

test('a Service without a pre-deploy Job is never held, and its deploys wait for nothing', async () => {
    const { projectId, service } = await setup();
    const created = await createService(db.pool, projectId, service(undefined));
    assert.ok(created.ok);
    assert.deepEqual([created.value.preDeployJobId, created.value.preDeploy], [null, null]);
    assert.equal(await held(projectId, created.value.id), false);
    const deployed = await updateService(db.pool, projectId, created.value.id, { imageDigest: `sha256:${'1'.repeat(64)}` });
    assert.ok(deployed.ok && deployed.value.preDeploy === null);
});

test('a new Service with one is held until its run succeeded; the run starts once the Job is ready, once', async () => {
    const { projectId, jobId, service } = await setup();
    const created = await createService(db.pool, projectId, service(jobId));
    assert.ok(created.ok);
    const id = created.value.id;
    assert.deepEqual(created.value.preDeploy, { state: 'pending', runId: null });
    assert.equal(await held(projectId, id), true);
    const { kube, runs, ready, stale, finish, setDown } = cluster(projectId, jobId);
    const now = async () => (await getService(db.pool, projectId, id))?.preDeploy;

    // The CronJob is not there yet, then carries an older spec: the run would not be what the Job says now.
    await preDeployPass(deps(kube));
    stale();
    await preDeployPass(deps(kube));
    assert.equal(runs.size, 0);
    assert.deepEqual(await now(), { state: 'pending', runId: null });

    await ready();
    setDown(true);
    await preDeployPass(deps(kube));
    assert.deepEqual(await now(), { state: 'pending', runId: null }, 'Kubernetes down: tried again');
    setDown(false);
    await preDeployPass(deps(kube));
    const name = preDeployRunName(jobId, id, 1);
    assert.deepEqual([...runs.keys()], [name]);
    assert.deepEqual(runs.get(name)?.metadata.ownerReferences?.[0]?.uid, 'cron-uid');
    assert.deepEqual(await now(), { state: 'running', runId: name });
    assert.equal(await held(projectId, id), true);

    // Still going: nothing changes, and no second run.
    await preDeployPass(deps(kube));
    assert.equal(runs.size, 1);
    assert.deepEqual(await now(), { state: 'running', runId: name });

    finish(name, 'Complete');
    await preDeployPass(deps(kube));
    assert.deepEqual(await now(), { state: 'succeeded', runId: name });
    assert.equal(await held(projectId, id), false, 'the rollout goes');
});

test('every later deploy runs it again; a failed run holds the rollout until the next deploy', async () => {
    const { projectId, jobId, service } = await setup();
    const created = await createService(db.pool, projectId, service(jobId));
    assert.ok(created.ok);
    const id = created.value.id;
    const { kube, runs, ready, finish } = cluster(projectId, jobId);
    await ready();
    await preDeployPass(deps(kube));
    finish(preDeployRunName(jobId, id, 1), 'Complete');
    await preDeployPass(deps(kube));
    assert.equal(await held(projectId, id), false);

    const deployed = await updateService(db.pool, projectId, id, { imageDigest: `sha256:${'1'.repeat(64)}` });
    assert.ok(deployed.ok);
    assert.deepEqual(deployed.value.preDeploy, { state: 'pending', runId: null });
    assert.equal(await held(projectId, id), true, 'in the statement that stored the change');
    await preDeployPass(deps(kube));
    const second = preDeployRunName(jobId, id, 2);
    assert.ok(runs.has(second));
    finish(second, 'Failed');
    await preDeployPass(deps(kube));
    assert.deepEqual((await getService(db.pool, projectId, id))?.preDeploy, { state: 'failed', runId: second });
    assert.equal(await held(projectId, id), true, 'nothing rolls out');
    await preDeployPass(deps(kube));
    assert.equal(runs.size, 2, 'not tried again by itself');

    // A change without a deploy of anything: nothing to wait for.
    const same = await updateService(db.pool, projectId, id, {});
    assert.ok(same.ok && same.value.preDeploy?.state === 'failed');
    // The next deploy tries again.
    assert.ok((await updateService(db.pool, projectId, id, { replicas: 2 })).ok);
    await preDeployPass(deps(kube));
    assert.ok(runs.has(preDeployRunName(jobId, id, 3)));
});

test('a run that is gone before it finished counts as failed; an outcome of an older deploy changes nothing', async () => {
    const { projectId, jobId, service } = await setup();
    const created = await createService(db.pool, projectId, service(jobId));
    assert.ok(created.ok);
    const id = created.value.id;
    const { kube, runs, ready, finish } = cluster(projectId, jobId);
    await ready();
    await preDeployPass(deps(kube));
    runs.delete(preDeployRunName(jobId, id, 1));
    await preDeployPass(deps(kube));
    assert.equal((await getService(db.pool, projectId, id))?.preDeploy?.state, 'failed');

    // Deploy 2 is running when deploy 3 arrives: the pass that read deploy 2 records nothing over it.
    assert.ok((await updateService(db.pool, projectId, id, { replicas: 2 })).ok);
    await preDeployPass(deps(kube));
    finish(preDeployRunName(jobId, id, 2), 'Complete');
    const crossing: ControlPlaneKube = {
        ...kube,
        listJobs: async (namespace, selector) => {
            assert.ok((await updateService(db.pool, projectId, id, { replicas: 3 })).ok);
            return kube.listJobs(namespace, selector);
        },
    };
    await preDeployPass(deps(crossing));
    assert.deepEqual((await getService(db.pool, projectId, id))?.preDeploy, { state: 'pending', runId: null });
    assert.equal(await held(projectId, id), true);
});

test('taking the pre-deploy Job off releases the Service; a Job that a Service names cannot be deleted', async () => {
    const { projectId, jobId, service } = await setup();
    const created = await createService(db.pool, projectId, service(jobId));
    assert.ok(created.ok);
    assert.ok((await createService(db.pool, projectId, service(jobId, 'web'))).ok);
    assert.deepEqual(await deleteJob(db.pool, projectId, jobId), { kind: 'pre-deploy', services: ['api', 'web'] });

    const without = await updateService(db.pool, projectId, created.value.id, { preDeployJobId: null });
    assert.ok(without.ok);
    assert.deepEqual([without.value.preDeployJobId, without.value.preDeploy], [null, null]);
    assert.equal(await held(projectId, created.value.id), false);
    // Naming one is a deploy that waits for it.
    const again = await updateService(db.pool, projectId, created.value.id, { preDeployJobId: jobId });
    assert.ok(again.ok && again.value.preDeploy?.state === 'pending');
});

test("two Services that name one Job each get a run of their own; a deleted Project takes its Services and Jobs along", async () => {
    const { projectId, jobId, service } = await setup();
    const api = await createService(db.pool, projectId, service(jobId));
    const web = await createService(db.pool, projectId, service(jobId, 'web'));
    assert.ok(api.ok && web.ok);
    const { kube, runs, ready, finish } = cluster(projectId, jobId);
    await ready();
    await preDeployPass(deps(kube));
    const [first, second] = [preDeployRunName(jobId, api.value.id, 1), preDeployRunName(jobId, web.value.id, 1)];
    assert.notEqual(first, second);
    // The pass also visits what earlier tests left waiting; these are the two of this Job.
    assert.deepEqual([...runs.keys()].filter((name) => name.startsWith(`job-${jobId}-`)).sort(), [first, second].sort());
    assert.match(first, /^job-[0-9a-f-]{36}-p[0-9a-f]{8}1$/);
    assert.ok(first.length <= 63);
    finish(first, 'Complete');
    await preDeployPass(deps(kube));
    assert.equal(await held(projectId, api.value.id), false);
    assert.equal(await held(projectId, web.value.id), true, 'its own run is still going');

    // The Service's reference to its Job does not keep the Project's rows from going together.
    await db.pool.query('delete from projects where id = $1', [projectId]);
    assert.equal((await db.pool.query('select 1 from services where project_id = $1', [projectId])).rowCount, 0);
});

test('while its Account has a Hold no run is started; it starts once the Hold is lifted', async () => {
    const { projectId, jobId, service } = await setup();
    const created = await createService(db.pool, projectId, service(jobId));
    assert.ok(created.ok);
    const { kube, runs, ready } = cluster(projectId, jobId);
    await ready();
    const account = await db.pool.query<{ account_id: string }>('select account_id from projects where id = $1', [projectId]);
    const accountId = account.rows[0]?.account_id as string;
    await placeHold(db.pool, accountId, 'unpaid');
    const own = () => [...runs.keys()].filter((name) => name.startsWith(`job-${jobId}-`)).length;
    await preDeployPass(deps(kube));
    assert.equal(own(), 0);
    assert.deepEqual((await getService(db.pool, projectId, created.value.id))?.preDeploy, { state: 'pending', runId: null });
    await liftHold(db.pool, accountId, 'unpaid');
    await preDeployPass(deps(kube));
    assert.equal(own(), 1);
});

test("a run does not start before the Service's own role is there in the Database: it could grant it nothing", async () => {
    const { projectId, jobId, service } = await setup();
    const database = await createDatabase(db.pool, projectId, { name: 'main', memoryMb: 256, storageGb: 1, homeSite: SITE });
    assert.ok(database.ok);
    const created = await createService(db.pool, projectId, { ...service(jobId), databases: [{ id: database.value.id, access: 'own' }] });
    assert.ok(created.ok);
    const kek = { id: 'kek-1', key: randomBytes(32) };
    assert.ok((await syncDefinitionRoles(db.pool, kek, projectId, { kind: 'service', id: created.value.id, name: 'api' }, [database.value.id])).ok);
    const { kube, runs, ready } = cluster(projectId, jobId);
    await ready();
    await preDeployPass(deps(kube));
    assert.equal(runs.size, 0, 'the role is stored, and nothing has said it is there');
    assert.deepEqual((await getService(db.pool, projectId, created.value.id))?.preDeploy, { state: 'pending', runId: null });
    await db.pool.query('update definition_roles set ready_at = now() where service_id = $1', [created.value.id]);
    await preDeployPass(deps(kube));
    assert.equal(runs.size, 1);
    assert.equal((await getService(db.pool, projectId, created.value.id))?.preDeploy?.state, 'running');
});
