import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type JobRow, jobSpecVersion } from '@openupstream/sdk';
import type { KubeObject } from '../kube.js';
import { err, ok } from '../result.js';
import { fakeKube } from '../testing/kube.js';
import { NODE_BLOCKS, listNodes } from '../testing/nodes.js';
import { jobsPass } from './loop.js';
import { planJobs } from './manifests.js';
import { reconcileJobs } from './reconcile.js';

const project = { id: '11111111-1111-4111-8111-111111111111', accountId: 'a', name: 'shop', createdAt: '2026-10-31T00:00:00Z' };
const namespace = `project-${project.id}`;
const digest = `sha256:${'c'.repeat(64)}`;
const jobId = '22222222-2222-4222-8222-222222222222';
const row = (overrides: Partial<JobRow['job']> = {}): JobRow => ({
    project,
    job: {
        id: jobId,
        name: 'nightly',
        image: 'ghcr.io/acme/api:v1',
        imageDigest: digest,
        command: ['node', 'dist/nightly.js'],
        args: null,
        memoryMb: 256,
        cpuMillicores: 250,
        cpuBurst: 2,
        timeoutSeconds: 600,
        schedule: '0 3 * * *',
        timeZone: 'Europe/Berlin',
        ...overrides,
    },
    pinnedImage: `ghcr.io/acme/api@${digest}`,
    site: 'ovh-lim',
    databases: [],
    secrets: [],
    variables: {},
});

interface CronJobSpec {
    schedule: string;
    suspend: boolean;
    timeZone: string;
    concurrencyPolicy: string;
    successfulJobsHistoryLimit: number;
    failedJobsHistoryLimit: number;
    jobTemplate: {
        metadata: { labels: Record<string, string> };
        spec: {
            backoffLimit: number;
            activeDeadlineSeconds: number;
            ttlSecondsAfterFinished: number;
            template: {
                metadata: { labels: Record<string, string>; annotations: Record<string, string> };
                spec: {
                    restartPolicy: string;
                    runtimeClassName: string;
                    automountServiceAccountToken: boolean;
                    imagePullSecrets: unknown;
                    affinity: { nodeAffinity: { preferredDuringSchedulingIgnoredDuringExecution: unknown } };
                    containers: { image: string; command?: string[]; args?: string[]; env?: { name: string }[]; envFrom: unknown; resources: unknown }[];
                };
            };
        };
    };
}
const specOf = (object: KubeObject | undefined) => object?.['spec'] as CronJobSpec;
const cronJobOf = (rows: JobRow[]) => planJobs(rows, NODE_BLOCKS).find((o) => o.kind === 'CronJob');

test("a Project's namespace and NetworkPolicies first, then each Job's CronJob", () => {
    const plan = planJobs([row(), row({ id: '33333333-3333-4333-8333-333333333333', name: 'once', schedule: null, timeZone: null })], NODE_BLOCKS);
    assert.deepEqual(
        plan.map((o) => `${o.kind} ${o.metadata.name}`),
        [
            `Namespace ${namespace}`,
            'NetworkPolicy project-isolation',
            'NetworkPolicy job-egress',
            `CronJob job-${jobId}`,
            'CronJob job-33333333-3333-4333-8333-333333333333',
        ],
    );
});

test('a Cron job runs on its schedule in its time zone, never overlapping, keeping 3 runs of each outcome', () => {
    const spec = specOf(cronJobOf([row()]));
    assert.equal(spec.schedule, '0 3 * * *');
    assert.equal(spec.suspend, false);
    assert.equal(spec.timeZone, 'Europe/Berlin');
    assert.equal(spec.concurrencyPolicy, 'Forbid');
    assert.deepEqual([spec.successfulJobsHistoryLimit, spec.failedJobsHistoryLimit], [3, 3]);
});

test('a Job without a schedule is a suspended template; time zones default to UTC', () => {
    const spec = specOf(cronJobOf([row({ schedule: null, timeZone: null })]));
    assert.equal(spec.suspend, true);
    assert.equal(spec.timeZone, 'Etc/UTC');
});

test('a run is one attempt under gVisor with the pinned image, its timeout, the Secrets and no API token, kept a day', () => {
    const job = specOf(cronJobOf([row({ args: ['--full'] })])).jobTemplate;
    assert.equal(job.spec.backoffLimit, 0);
    assert.equal(job.spec.activeDeadlineSeconds, 600);
    assert.equal(job.spec.ttlSecondsAfterFinished, 86400);
    const pod = job.spec.template.spec;
    assert.equal(pod.restartPolicy, 'Never');
    assert.equal(pod.runtimeClassName, 'gvisor');
    assert.equal(pod.automountServiceAccountToken, false);
    assert.deepEqual(pod.imagePullSecrets, [{ name: 'project-registry-auth' }]);
    const [container] = pod.containers;
    assert.equal(container?.image, `ghcr.io/acme/api@${digest}`);
    assert.deepEqual(container?.command, ['node', 'dist/nightly.js']);
    assert.deepEqual(container?.args, ['--full']);
    assert.equal(container?.envFrom, undefined, 'it names no Secret');
    // As a Service: CPU and memory reserved in full, CPU twice its request, memory and 2 GiB of disk as limits (decision 192), 300 Mbit/s each way.
    assert.deepEqual(container?.resources, {
        requests: { cpu: '250m', memory: '256Mi', 'ephemeral-storage': '100Mi' },
        limits: { cpu: '500m', memory: '256Mi', 'ephemeral-storage': '2Gi' },
    });
    assert.deepEqual(job.spec.template.metadata.annotations, { 'kubernetes.io/ingress-bandwidth': '300M', 'kubernetes.io/egress-bandwidth': '300M' });
    assert.deepEqual(pod.affinity.nodeAffinity.preferredDuringSchedulingIgnoredDuringExecution, [
        { weight: 100, preference: { matchExpressions: [{ key: 'topology.kubernetes.io/zone', operator: 'In', values: ['ovh-lim'] }] } },
    ]);
    // Without a command or args of its own, the image's are kept.
    const plain = specOf(cronJobOf([row({ command: null })])).jobTemplate.spec.template.spec.containers[0];
    assert.equal(plain?.command, undefined);
    assert.equal(plain?.args, undefined);
});

test("a run's CPU limit is its configured CPU times the Job's CPU burst (decision 198)", () => {
    const limit = (cpuBurst: 1 | 2 | 4) => {
        const [container] = specOf(cronJobOf([row({ cpuBurst })])).jobTemplate.spec.template.spec.containers;
        return (container?.resources as { limits: Record<string, string> }).limits['cpu'];
    };
    assert.deepEqual([limit(1), limit(2), limit(4)], ['250m', '500m', '1000m']);
});

test('runs carry the Job id the control plane lists them by, and the label the egress policy selects', () => {
    const job = specOf(cronJobOf([row()])).jobTemplate;
    for (const labels of [job.metadata.labels, job.spec.template.metadata.labels]) {
        assert.equal(labels['openupstream.io/job-id'], jobId);
        assert.equal(labels['openupstream.io/component'], 'jobs');
    }
    const egress = planJobs([row()], NODE_BLOCKS).find((o) => o.metadata.name === 'job-egress');
    const spec = egress?.['spec'] as { podSelector: unknown; egress: { to: { ipBlock?: { cidr: string; except?: string[] } }[]; ports?: unknown[] }[] };
    assert.deepEqual(spec.podSelector, { matchLabels: { 'openupstream.io/component': 'jobs' } });
    // Runs, like Service pods, reach the nodes on 80 and 443 only (decision 105).
    assert.ok(spec.egress.some((rule) => rule.to[0]?.ipBlock?.except?.includes('198.51.100.1/32')));
    assert.ok(spec.egress.some((rule) => rule.to[0]?.ipBlock?.cidr === '192.0.2.3/32' && rule.ports?.length === 2));
    // Runs reach the platform's public hostnames through their own node too (decision 104).
    assert.ok(spec.egress.some((rule) => JSON.stringify(rule.to).includes('"kubernetes.io/metadata.name":"traefik"') && rule.ports?.length === 2));
});

test("a run gets the Project's DATABASE_URLs as a Service does", () => {
    const databases = [{ id: '44444444-4444-4444-8444-444444444444', name: 'main' }];
    const container = specOf(cronJobOf([{ ...row(), databases }])).jobTemplate.spec.template.spec.containers[0];
    assert.deepEqual(container?.env?.map((variable) => variable.name), ['OUP_DATABASE_PASSWORD_MAIN', 'DATABASE_URL_MAIN', 'DATABASE_READ_URL_MAIN', 'DATABASE_URL', 'DATABASE_READ_URL']);
    assert.equal(specOf(cronJobOf([row()])).jobTemplate.spec.template.spec.containers[0]?.env, undefined);
});

test('the CronJob carries the spec version the control plane compares its row with', () => {
    assert.equal(cronJobOf([row()])?.metadata.annotations?.['openupstream.io/spec-version'], jobSpecVersion(row()));
});


test("a deleted Job's CronJob is removed; its runs are left to Kubernetes", async () => {
    const gone = 'job-99999999-9999-4999-8999-999999999999';
    const { kube, removed } = fakeKube([
        { apiVersion: 'batch/v1', kind: 'CronJob', namespace, name: gone },
        { apiVersion: 'batch/v1', kind: 'Job', namespace, name: `${gone}-abc123` },
    ]);
    const report = await reconcileJobs(kube, [row()], NODE_BLOCKS);
    assert.deepEqual(removed, [`CronJob ${gone}`]);
    assert.equal(report.failed.length, 0);
});

test('without the Jobs nothing is applied or deleted', async () => {
    const { kube, applied, removed } = fakeKube([{ apiVersion: 'batch/v1', kind: 'CronJob', namespace, name: 'job-x' }]);
    const log = await jobsPass(async () => err({ kind: 'unreachable', message: 'down' }), listNodes, kube);
    assert.equal(log.msg, 'cannot get the Jobs');
    assert.deepEqual([applied, removed], [[], []]);
    const done = await jobsPass(async () => ok([row()]), listNodes, kube);
    assert.equal(done['jobs'], 1);
});

test('without the Nodes nothing is applied or deleted', async () => {
    const { kube, applied, removed } = fakeKube([{ apiVersion: 'batch/v1', kind: 'CronJob', namespace, name: 'job-x' }]);
    const log = await jobsPass(async () => ok([row()]), async () => ok([]), kube);
    assert.equal(log.msg, 'cannot get the Nodes, nothing applied');
    assert.deepEqual([applied, removed], [[], []]);
});

test("a Job with a grant on a Key gets a ServiceAccount, and its runs the token for the key API; one without gets neither", () => {
    const name = 'job-33333333-3333-4333-8333-333333333333';
    const plain = planJobs([row()], NODE_BLOCKS);
    assert.equal(plain.some((o) => o.kind === 'ServiceAccount'), false);
    const granted = planJobs([{ ...row(), keyAccess: true }], NODE_BLOCKS);
    assert.deepEqual(granted.map((o) => o.kind), ['Namespace', 'NetworkPolicy', 'NetworkPolicy', 'ServiceAccount', 'CronJob']);
    const account = granted.find((o) => o.kind === 'ServiceAccount');
    assert.equal(account?.metadata.name, granted.find((o) => o.kind === 'CronJob')?.metadata.name);
    assert.equal(account?.metadata.labels?.['openupstream.io/component'], 'jobs');
    const pod = (specOf(granted.find((o) => o.kind === 'CronJob')).jobTemplate.spec.template.spec as unknown) as Record<string, unknown> & { containers: Record<string, unknown>[] };
    assert.equal(pod['serviceAccountName'], account?.metadata.name);
    assert.equal(pod['serviceAccount'], account?.metadata.name, 'both names, so withdrawing the grant removes both');
    assert.equal(pod['automountServiceAccountToken'], false);
    assert.deepEqual(pod['volumes'], [
        { name: 'openupstream-token', projected: { sources: [{ serviceAccountToken: { audience: 'openupstream-keys', expirationSeconds: 3600, path: 'token' } }] } },
    ]);
    assert.deepEqual(pod.containers[0]?.['volumeMounts'], [{ name: 'openupstream-token', mountPath: '/var/run/secrets/openupstream', readOnly: true }]);
    assert.deepEqual((pod.containers[0]?.['env'] as { name: string }[]).map((entry) => entry.name), ['OUP_KEYS_URL', 'OUP_KEYS_TOKEN_FILE']);
    assert.ok(name.startsWith('job-'));
    // The grant is part of the spec version: until the CronJob carries it, no run starts without its token.
    const version = (rows: JobRow[]) => cronJobOf(rows)?.metadata.annotations;
    assert.notDeepEqual(version([{ ...row(), keyAccess: true }]), version([row()]));
    assert.notDeepEqual(version([{ ...row(), mailAccess: true }]), version([row()]));
    assert.deepEqual(version([{ ...row(), keyAccess: false }]), version([row()]));
});

test("Job runs reach the control plane's pods on the key API's and the mail API's port", () => {
    const policy = planJobs([row()], NODE_BLOCKS).find((o) => o.metadata.name === 'job-egress');
    const rules = (policy?.['spec'] as { egress: { to: unknown[]; ports?: { port: number }[] }[] }).egress;
    assert.deepEqual(rules.filter((rule) => JSON.stringify(rule.to).includes('control-plane')).map((rule) => rule.ports), [[{ port: 8084, protocol: 'TCP' }, { port: 8086, protocol: 'TCP' }]]);
});

test("a run gets the Job's Variables and the Kubernetes Secret of the Secrets it names (decision 170)", () => {
    const container = (overrides: Partial<JobRow>) => specOf(cronJobOf([{ ...row(), ...overrides }])).jobTemplate.spec.template.spec.containers[0];
    const named = container({ secrets: ['SITE_LOGINS'], variables: { SITES: 'a,b' } });
    assert.deepEqual(named?.envFrom, [{ secretRef: { name: `job-${row().job.id}-env` } }]);
    assert.deepEqual(named?.env?.[0], { name: 'SITES', value: 'a,b' });
    assert.equal(container({ secrets: [], variables: {} })?.envFrom, undefined);
});

test("only the Jobs that name a Database can connect to its pods, by a policy of their own kind (decision 173)", () => {
    const main = { id: '44444444-4444-4444-8444-444444444444', name: 'main' };
    const other = { ...row({ id: '77777777-7777-4777-8777-777777777777', name: 'cleanup' }) };
    const policies = planJobs([{ ...row(), databases: [main] }, other], NODE_BLOCKS).filter((o) => o.kind === 'NetworkPolicy');
    assert.deepEqual(policies.map((o) => o.metadata.name), ['project-isolation', `job-database-${main.id}`, 'job-egress']);
    const spec = policies.find((o) => o.metadata.name === `job-database-${main.id}`)?.['spec'] as {
        podSelector: { matchLabels: Record<string, string>; matchExpressions: { key: string; values: string[] }[] };
        egress: unknown[];
    };
    assert.deepEqual(spec.podSelector.matchLabels, { 'openupstream.io/component': 'jobs' });
    assert.deepEqual(spec.podSelector.matchExpressions, [{ key: 'openupstream.io/job-id', operator: 'In', values: [row().job.id] }]);
    assert.deepEqual(spec.egress, [
        {
            to: [
                { podSelector: { matchLabels: { 'cnpg.io/cluster': `db-${main.id}`, 'cnpg.io/podRole': 'instance' } } },
                { podSelector: { matchExpressions: [{ key: 'cnpg.io/poolerName', operator: 'In', values: [`db-${main.id}-pooler`, `db-${main.id}-pooler-ro`] }] } },
            ],
            ports: [{ port: 5432, protocol: 'TCP' }],
        },
    ]);
    const egress = policies.find((o) => o.metadata.name === 'job-egress')?.['spec'] as { egress: { to: unknown[] }[] };
    assert.ok(egress.egress.some((rule) => JSON.stringify(rule.to).includes('"DoesNotExist"')));
});

test('a Job that waits for its role in a Database keeps the CronJob it has, and a new one gets none (decision 173)', async () => {
    const name = `job-${jobId}`;
    const other = row({ id: '33333333-3333-4333-8333-333333333333', name: 'weekly' });
    // It runs already: its CronJob is neither applied with the new definition nor pruned.
    const running = fakeKube([{ apiVersion: 'batch/v1', kind: 'CronJob', namespace, name }]);
    const report = await reconcileJobs(running.kube, [{ ...row(), held: true }, other], NODE_BLOCKS);
    assert.deepEqual(running.removed, []);
    assert.ok(!running.applied.includes(`CronJob ${name}`));
    assert.ok(running.applied.includes('CronJob job-33333333-3333-4333-8333-333333333333'), 'the others go on');
    assert.ok(running.applied.includes(`Namespace ${namespace}`), "and so does the Project's own");
    assert.equal(report.failed.length, 0);
    // A new one: no CronJob yet, so nothing can start a run of it. Once its role is there, it is applied.
    const fresh = fakeKube([]);
    await reconcileJobs(fresh.kube, [{ ...row(), held: true }], NODE_BLOCKS);
    assert.ok(!fresh.applied.includes(`CronJob ${name}`));
    await reconcileJobs(fresh.kube, [row()], NODE_BLOCKS);
    assert.ok(fresh.applied.includes(`CronJob ${name}`));
    // Whether it is held is not part of what the CronJob is compared with.
    const waiting: JobRow = { ...row(), held: true };
    assert.equal(jobSpecVersion(waiting), jobSpecVersion(row()));
});
