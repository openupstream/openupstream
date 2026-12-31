import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServiceRow } from '@openupstream/sdk';
import type { KubeObject } from '../kube.js';
import { err, ok } from '../result.js';
import { fakeKube } from '../testing/kube.js';
import { NODE_BLOCKS, listNodes } from '../testing/nodes.js';
import { servicesPass } from './loop.js';
import { planServices } from './manifests.js';
import { reconcileServices } from './reconcile.js';

const project = { id: '11111111-1111-4111-8111-111111111111', accountId: 'a', name: 'shop', createdAt: '2026-10-31T00:00:00Z' };
const namespace = `project-${project.id}`;
const digest = `sha256:${'c'.repeat(64)}`;
const row = (overrides: Partial<ServiceRow['service']> = {}, site: ServiceRow['site'] = 'ovh-lim'): ServiceRow => ({
    project,
    service: {
        id: '22222222-2222-4222-8222-222222222222',
        name: 'api',
        image: 'ghcr.io/acme/api:v1',
        imageDigest: digest,
        replicas: 1,
        memoryMb: 256,
        cpuMillicores: 250,
        cpuBurst: 2,
        port: 8080,
        ...overrides,
    },
    pinnedImage: `ghcr.io/acme/api@${digest}`,
    site,
    secrets: [],
    variables: {},
    envVersion: 'v1',
    databases: [],
});

type PodSpec = {
    terminationGracePeriodSeconds?: number;
    runtimeClassName: string;
    automountServiceAccountToken: boolean;
    imagePullSecrets: unknown;
    affinity: { nodeAffinity: Record<string, unknown> };
    topologySpreadConstraints?: unknown[];
    containers: { image: string; env?: unknown; envFrom: unknown; resources: unknown; ports: unknown; lifecycle?: unknown }[];
};
const podOf = (object: KubeObject | undefined) =>
    (object?.['spec'] as { template: { metadata: { annotations: Record<string, string> }; spec: PodSpec } }).template;

test("a Project's namespace and NetworkPolicies first, then each Service's Deployment and Service", () => {
    const plan = planServices([row(), row({ id: '33333333-3333-4333-8333-333333333333', name: 'worker' })], NODE_BLOCKS);
    assert.deepEqual(
        plan.map((o) => `${o.kind} ${o.metadata.name}`),
        [
            `Namespace ${namespace}`,
            'NetworkPolicy project-isolation',
            'NetworkPolicy service-egress',
            'Deployment svc-22222222-2222-4222-8222-222222222222',
            'Service svc-22222222-2222-4222-8222-222222222222',
            'Service api',
            'Deployment svc-33333333-3333-4333-8333-333333333333',
            'Service svc-33333333-3333-4333-8333-333333333333',
            'Service worker',
        ],
    );
});

test('a worker without a port gets no Kubernetes Service, no container port and no readiness probe', () => {
    const plan = planServices([row({ port: null })], NODE_BLOCKS);
    assert.deepEqual(plan.filter((o) => o.kind === 'Service'), []);
    const container = podOf(plan.find((o) => o.kind === 'Deployment')).spec.containers[0] as Record<string, unknown> | undefined;
    assert.equal(container?.['ports'], undefined);
    assert.equal(container?.['readinessProbe'], undefined);
    assert.equal(container?.['startupProbe'], undefined);
    const spec = plan.find((o) => o.kind === 'Deployment')?.['spec'] as { minReadySeconds?: number };
    assert.equal(spec.minReadySeconds, 5, 'a worker that crashes at start does not replace the old pods');
    assert.equal((planServices([row()], NODE_BLOCKS).find((o) => o.kind === 'Deployment')?.['spec'] as { minReadySeconds?: number }).minReadySeconds, undefined);
});

test('a Service with a port is probed every second until it first listens, for up to 5 minutes, then every 5 s', () => {
    const container = podOf(planServices([row()], NODE_BLOCKS).find((o) => o.kind === 'Deployment')).spec.containers[0] as Record<string, unknown> | undefined;
    assert.deepEqual(container?.['startupProbe'], { tcpSocket: { port: 'http' }, periodSeconds: 1, failureThreshold: 300 });
    assert.deepEqual(container?.['readinessProbe'], { tcpSocket: { port: 'http' }, periodSeconds: 5 });
});

test("the container gets a DATABASE_URL and a DATABASE_READ_URL per Database of the Project, the oldest's also without its name, and no password in the manifest", () => {
    assert.equal(podOf(planServices([row()], NODE_BLOCKS).find((o) => o.kind === 'Deployment')).spec.containers[0]?.env, undefined);
    const databases = [
        { id: '44444444-4444-4444-8444-444444444444', name: 'main' },
        { id: '55555555-5555-4555-8555-555555555555', name: 'events-db' },
    ];
    const pod = podOf(planServices([{ ...row(), databases }], NODE_BLOCKS).find((o) => o.kind === 'Deployment'));
    const pooler = (id: string) => `db-${id}-pooler.${namespace}.svc.cluster.local:5432`;
    const standby = (id: string) => `db-${id}-pooler-ro.${namespace}.svc.cluster.local:5432`;
    assert.deepEqual(pod.spec.containers[0]?.env, [
        { name: 'OUP_DATABASE_PASSWORD_MAIN', valueFrom: { secretKeyRef: { name: `db-${databases[0]?.id}-app`, key: 'password' } } },
        { name: 'DATABASE_URL_MAIN', value: `postgres://app:$(OUP_DATABASE_PASSWORD_MAIN)@${pooler(databases[0]?.id ?? '')}/app` },
        { name: 'DATABASE_READ_URL_MAIN', value: `postgres://app:$(OUP_DATABASE_PASSWORD_MAIN)@${standby(databases[0]?.id ?? '')}/app` },
        { name: 'OUP_DATABASE_PASSWORD_EVENTS_DB', valueFrom: { secretKeyRef: { name: `db-${databases[1]?.id}-app`, key: 'password' } } },
        { name: 'DATABASE_URL_EVENTS_DB', value: `postgres://app:$(OUP_DATABASE_PASSWORD_EVENTS_DB)@${pooler(databases[1]?.id ?? '')}/app` },
        { name: 'DATABASE_READ_URL_EVENTS_DB', value: `postgres://app:$(OUP_DATABASE_PASSWORD_EVENTS_DB)@${standby(databases[1]?.id ?? '')}/app` },
        { name: 'DATABASE_URL', value: `postgres://app:$(OUP_DATABASE_PASSWORD_MAIN)@${pooler(databases[0]?.id ?? '')}/app` },
        { name: 'DATABASE_READ_URL', value: `postgres://app:$(OUP_DATABASE_PASSWORD_MAIN)@${standby(databases[0]?.id ?? '')}/app` },
    ]);
});

test('the pod runs the pinned image under gVisor, with the registry credentials, and no API token', () => {
    const pod = podOf(planServices([row()], NODE_BLOCKS).find((o) => o.kind === 'Deployment'));
    assert.equal(pod.spec.runtimeClassName, 'gvisor');
    assert.equal(pod.spec.automountServiceAccountToken, false);
    assert.deepEqual(pod.spec.imagePullSecrets, [{ name: 'project-registry-auth' }]);
    const [container] = pod.spec.containers;
    assert.equal(container?.image, `ghcr.io/acme/api@${digest}`);
    assert.equal(container?.envFrom, undefined, 'it names no Secret');
    assert.deepEqual(container?.ports, [{ name: 'http', containerPort: 8080, protocol: 'TCP' }]);
    assert.equal(pod.metadata.annotations['openupstream.io/secrets-version'], 'v1');
});

test("the pod's CPU and memory are reserved in full, CPU limited to twice that so it uses idle cores; its disk is limited to 2 GiB, of which the scheduler counts 100 MiB", () => {
    const [container] = podOf(planServices([row()], NODE_BLOCKS).find((o) => o.kind === 'Deployment')).spec.containers;
    assert.deepEqual(container?.resources, {
        requests: { cpu: '250m', memory: '256Mi', 'ephemeral-storage': '100Mi' },
        limits: { cpu: '500m', memory: '256Mi', 'ephemeral-storage': '2Gi' },
    });
});

test('the CPU limit is the configured CPU times its CPU burst (decision 198); a burst other than 2× is a new spec version', () => {
    const deployment = (cpuBurst: 1 | 2 | 4) => planServices([row({ cpuBurst })], NODE_BLOCKS).find((o) => o.kind === 'Deployment');
    const limit = (d: ReturnType<typeof deployment>) => (podOf(d).spec.containers[0]?.resources as { limits: Record<string, string> }).limits['cpu'];
    assert.deepEqual([limit(deployment(1)), limit(deployment(2)), limit(deployment(4))], ['250m', '500m', '1000m']);
    const version = (d: ReturnType<typeof deployment>) => (d as unknown as { metadata: { annotations: Record<string, string> } }).metadata.annotations['openupstream.io/spec-version'];
    assert.notEqual(version(deployment(4)), version(deployment(2)));
    assert.equal(version(deployment(2))?.includes('burst'), false, 'the default leaves the version as it was');
});

test("a Service's command and args replace the image's and are a new spec version; without them the container has neither (decision 239)", () => {
    const deployment = (service: Partial<ServiceRow['service']>) => planServices([row(service)], NODE_BLOCKS).find((o) => o.kind === 'Deployment');
    const container = (d: ReturnType<typeof deployment>) => podOf(d).spec.containers[0] as unknown as { command?: string[]; args?: string[] };
    const version = (d: ReturnType<typeof deployment>) => d?.metadata.annotations?.['openupstream.io/spec-version'];
    const plain = deployment({});
    assert.equal('command' in container(plain) || 'args' in container(plain), false);
    const set = deployment({ command: ['cloudflared', 'tunnel'], args: ['run'] });
    assert.deepEqual([container(set).command, container(set).args], [['cloudflared', 'tunnel'], ['run']]);
    assert.deepEqual(container(deployment({ command: ['sh', '-c', 'echo $(date) $$'] })).command, ['sh', '-c', 'echo $$(date) $$$$'], 'Kubernetes makes it what was typed');
    assert.notEqual(version(set), version(plain));
    assert.notEqual(version(deployment({ command: ['run'] })), version(deployment({ args: ['run'] })));
});

test('a row without a CPU burst (a control plane from before decision 198) bursts 2×', () => {
    const { cpuBurst: _, ...service } = row().service;
    const deployment = planServices([{ ...row(), service: service as ServiceRow['service'] }], NODE_BLOCKS).find((o) => o.kind === 'Deployment');
    assert.equal((podOf(deployment).spec.containers[0]?.resources as { limits: Record<string, string> }).limits['cpu'], '500m');
});

test('a stopFirst Service stops its old pods before new ones start (decision 161); overlap is the default and keeps the version', () => {
    const deployment = (rollout?: 'overlap' | 'stopFirst') =>
        planServices([row(rollout === undefined ? {} : { rollout })], NODE_BLOCKS).find((o) => o.kind === 'Deployment') as unknown as {
            metadata: { annotations: Record<string, string> };
            spec: { strategy: unknown };
        };
    assert.deepEqual(deployment('stopFirst').spec.strategy, { type: 'Recreate' });
    assert.deepEqual(deployment('overlap').spec.strategy, { type: 'RollingUpdate', rollingUpdate: { maxSurge: '100%', maxUnavailable: 0 } }, 'every new pod starts at once, no old one stops before');
    assert.deepEqual(deployment().spec.strategy, deployment('overlap').spec.strategy, 'a row from before decision 161 overlaps');
    const version = (d: ReturnType<typeof deployment>) => d.metadata.annotations['openupstream.io/spec-version'];
    assert.equal(version(deployment('overlap')), version(deployment()), 'overlap leaves the version as it was');
    assert.notEqual(version(deployment('stopFirst')), version(deployment('overlap')));
});

test("the template requests the memory the sizing pass measured as of the last deploy, below the limit it pays for (decision 193)", () => {
    const deployment = (memoryRequestMb?: number) =>
        planServices([{ ...row({ memoryMb: 1024 }), ...(memoryRequestMb === undefined ? {} : { memoryRequestMb }) }], NODE_BLOCKS).find((o) => o.kind === 'Deployment');
    const memory = (d: ReturnType<typeof deployment>) => {
        const [container] = podOf(d).spec.containers;
        return container?.resources as { requests: Record<string, string>; limits: Record<string, string> };
    };
    assert.deepEqual([memory(deployment(300)).requests['memory'], memory(deployment(300)).limits['memory']], ['300Mi', '1024Mi']);
    assert.equal(memory(deployment()).requests['memory'], '1024Mi', 'without one, the limit');
    const version = (d: ReturnType<typeof deployment>) => (d as unknown as { metadata: { annotations: Record<string, string> } }).metadata.annotations['openupstream.io/spec-version'];
    assert.notEqual(version(deployment(300)), version(deployment()), 'a new template request is a new spec version');
});

test('the pod is limited to 300 Mbit/s each way by the annotations the CNI reads', () => {
    const { annotations } = podOf(planServices([row()], NODE_BLOCKS).find((o) => o.kind === 'Deployment')).metadata;
    assert.equal(annotations['kubernetes.io/ingress-bandwidth'], '300M');
    assert.equal(annotations['kubernetes.io/egress-bandwidth'], '300M');
});

test('a single replica prefers its Site; more are spread over both compute Sites', () => {
    const single = podOf(planServices([row()], NODE_BLOCKS).find((o) => o.kind === 'Deployment'));
    assert.deepEqual(single.spec.affinity.nodeAffinity['preferredDuringSchedulingIgnoredDuringExecution'], [
        { weight: 100, preference: { matchExpressions: [{ key: 'topology.kubernetes.io/zone', operator: 'In', values: ['ovh-lim'] }] } },
    ]);
    assert.equal(single.spec.topologySpreadConstraints, undefined);
    const spread = podOf(planServices([row({ replicas: 3 })], NODE_BLOCKS).find((o) => o.kind === 'Deployment'));
    assert.equal(spread.spec.affinity.nodeAffinity['preferredDuringSchedulingIgnoredDuringExecution'], undefined);
    assert.deepEqual(spread.spec.topologySpreadConstraints, [
        {
            maxSkew: 1,
            topologyKey: 'topology.kubernetes.io/zone',
            whenUnsatisfiable: 'DoNotSchedule',
            nodeTaintsPolicy: 'Honor',
            labelSelector: { matchLabels: { 'openupstream.io/service-id': '22222222-2222-4222-8222-222222222222' } },
            matchLabelKeys: ['pod-template-hash'],
        },
    ]);
    for (const pod of [single, spread]) {
        assert.deepEqual(pod.spec.affinity.nodeAffinity['requiredDuringSchedulingIgnoredDuringExecution'], {
            nodeSelectorTerms: [{ matchExpressions: [{ key: 'openupstream.io/compute-site', operator: 'In', values: ['true'] }] }],
        });
    }
});

type EgressRule = { to: { ipBlock?: { cidr: string; except?: string[] } }[]; ports?: { port: number; protocol: string }[] };
const egressOf = (plan: KubeObject[]) =>
    (plan.find((o) => o.metadata.name === 'service-egress')?.['spec'] as { podSelector: unknown; egress: EgressRule[] });

test('Service pods reach DNS, their own namespace and the internet, never a private range', () => {
    const spec = egressOf(planServices([row()], NODE_BLOCKS));
    assert.deepEqual(spec.podSelector, { matchLabels: { 'openupstream.io/component': 'services' } });
    const internet = spec.egress.find((rule) => rule.to.some((peer) => peer.ipBlock?.cidr === '0.0.0.0/0'));
    assert.deepEqual(internet?.to.map((peer) => peer.ipBlock?.cidr), ['0.0.0.0/0', '::/0']);
    assert.equal(internet?.ports, undefined);
    assert.ok(internet?.to[0]?.ipBlock?.except?.includes('10.0.0.0/8'));
    assert.ok(internet?.to[0]?.ipBlock?.except?.includes('169.254.0.0/16'));
});

test("Service pods reach the nodes' addresses on 80 and 443 only, not the Kubernetes API, kubelet or etcd", () => {
    const spec = egressOf(planServices([row()], NODE_BLOCKS));
    const [v4, v6] = spec.egress.find((rule) => rule.to.some((peer) => peer.ipBlock?.cidr === '0.0.0.0/0'))?.to ?? [];
    for (const cidr of NODE_BLOCKS.v4) {
        assert.ok(v4?.ipBlock?.except?.includes(cidr), cidr);
    }
    assert.ok(v6?.ipBlock?.except?.includes('2001:db8::2/128'));
    const nodeRules = spec.egress.filter((rule) => rule.to.some((peer) => peer.ipBlock?.cidr === '198.51.100.1/32'));
    assert.deepEqual(nodeRules, [
        {
            to: ['192.0.2.3/32', '198.51.100.1/32', '203.0.113.2/32', '2001:db8::2/128'].map((cidr) => ({ ipBlock: { cidr } })),
            ports: [
                { port: 80, protocol: 'TCP' },
                { port: 443, protocol: 'TCP' },
            ],
        },
    ]);
});

test("Service pods reach Traefik's pods on their two ports, for the platform's public hostnames through their own node", () => {
    const policy = planServices([row()], NODE_BLOCKS).find((o) => o.metadata.name === 'service-egress');
    const spec = policy?.['spec'] as { egress: { to: unknown[]; ports?: unknown[] }[] };
    const ingress = spec.egress.find((rule) =>
        rule.to.some((peer) => JSON.stringify(peer).includes('"kubernetes.io/metadata.name":"traefik"')),
    );
    assert.deepEqual(ingress, {
        to: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'traefik' } }, podSelector: { matchLabels: { 'app.kubernetes.io/name': 'traefik' } } }],
        ports: [
            { port: 8000, protocol: 'TCP' },
            { port: 8443, protocol: 'TCP' },
        ],
    });
});

test('new Secrets roll the Service: the version is on the pod template', () => {
    const before = podOf(planServices([row()], NODE_BLOCKS).find((o) => o.kind === 'Deployment'));
    const after = podOf(planServices([{ ...row(), envVersion: 'v2' }], NODE_BLOCKS).find((o) => o.kind === 'Deployment'));
    assert.notDeepEqual(before.metadata.annotations, after.metadata.annotations);
});


test("a deleted Service's Deployment goes before its Service; the shared NetworkPolicy is never listed for pruning", async () => {
    const gone = 'svc-99999999-9999-4999-8999-999999999999';
    const { kube, removed } = fakeKube([
        { apiVersion: 'apps/v1', kind: 'Deployment', namespace, name: gone },
        { apiVersion: 'v1', kind: 'Service', namespace, name: gone },
    ]);
    const report = await reconcileServices(kube, [row()], NODE_BLOCKS);
    assert.deepEqual(removed, [`Deployment ${gone}`, `Service ${gone}`]);
    assert.equal(report.failed.length, 0);
    const shared = planServices([row()], NODE_BLOCKS).filter((o) => o.metadata.labels?.['openupstream.io/component'] !== 'services');
    assert.deepEqual(shared.map((o) => o.kind), ['Namespace', 'NetworkPolicy']);
});

test('two or more replicas get a PodDisruptionBudget that lets a drain stop one ready pod at a time; a single replica none', () => {
    const name = 'svc-22222222-2222-4222-8222-222222222222';
    assert.deepEqual(
        planServices([row({ replicas: 2 })], NODE_BLOCKS)
            .filter((o) => o.metadata.labels?.['openupstream.io/service-id'] !== undefined)
            .map((o) => o.kind),
        ['Deployment', 'PodDisruptionBudget', 'Service', 'Service'],
    );
    const budget = planServices([row({ replicas: 2 })], NODE_BLOCKS).find((o) => o.kind === 'PodDisruptionBudget');
    assert.equal(budget?.metadata.name, name);
    assert.equal(budget?.metadata.labels?.['openupstream.io/component'], 'services');
    assert.deepEqual(budget?.['spec'], {
        maxUnavailable: 1,
        selector: { matchLabels: { 'openupstream.io/service-id': '22222222-2222-4222-8222-222222222222' } },
        unhealthyPodEvictionPolicy: 'AlwaysAllow',
    });
    assert.deepEqual(planServices([row()], NODE_BLOCKS).filter((o) => o.kind === 'PodDisruptionBudget'), []);
});

test("a Service scaled down to one replica loses its PodDisruptionBudget; a deleted one's goes before its Deployment", async () => {
    const name = 'svc-22222222-2222-4222-8222-222222222222';
    const gone = 'svc-99999999-9999-4999-8999-999999999999';
    const { kube, removed } = fakeKube([
        { apiVersion: 'policy/v1', kind: 'PodDisruptionBudget', namespace, name },
        { apiVersion: 'policy/v1', kind: 'PodDisruptionBudget', namespace, name: gone },
        { apiVersion: 'apps/v1', kind: 'Deployment', namespace, name: gone },
    ]);
    await reconcileServices(kube, [row()], NODE_BLOCKS);
    assert.deepEqual(removed, [`PodDisruptionBudget ${name}`, `PodDisruptionBudget ${gone}`, `Deployment ${gone}`]);
});

test('without the Services nothing is applied or deleted', async () => {
    const { kube, applied, removed } = fakeKube([{ apiVersion: 'apps/v1', kind: 'Deployment', namespace, name: 'svc-x' }]);
    const log = await servicesPass(async () => err({ kind: 'unreachable', message: 'down' }), listNodes, kube);
    assert.equal(log.msg, 'cannot get the Services');
    assert.deepEqual([applied, removed], [[], []]);
    const done = await servicesPass(async () => ok([row()]), listNodes, kube);
    assert.equal(done['services'], 1);
});

test('without the Nodes nothing is applied or deleted, so the egress policy in place stays', async () => {
    const existing = [{ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', namespace, name: 'service-egress' }];
    const failures = [
        async () => err({ status: 403, message: 'forbidden' }),
        async () => ok([]),
        async () => ok([{ name: 'new', addresses: [] }]),
    ];
    for (const failing of failures) {
        const { kube, applied, removed } = fakeKube(existing);
        const log = await servicesPass(async () => ok([row()]), failing, kube);
        assert.equal(log.msg, 'cannot get the Nodes, nothing applied');
        assert.deepEqual([applied, removed], [[], []]);
    }
});

test('the Deployment carries the spec version the control plane compares its row with', () => {
    const deployment = planServices([row()], NODE_BLOCKS).find((o) => o.kind === 'Deployment');
    assert.equal(deployment?.metadata.annotations?.['openupstream.io/spec-version'], `ghcr.io/acme/api@${digest}|1|256|250|8080|ovh-lim|env:v1|[[],[]]`);
});

test('an old pod keeps serving 5 s after it leaves the endpoints, then has the rest of 120 s to finish its requests', () => {
    const pod = podOf(planServices([row()], NODE_BLOCKS).find((o) => o.kind === 'Deployment'));
    assert.equal(pod.spec.terminationGracePeriodSeconds, 120);
    assert.deepEqual(pod.spec.containers[0]?.lifecycle, { preStop: { sleep: { seconds: 5 } } });
});

test('a worker gets the same 120 s to finish its work, but no preStop sleep: no Route sends it requests', () => {
    const pod = podOf(planServices([row({ port: null })], NODE_BLOCKS).find((o) => o.kind === 'Deployment'));
    assert.equal(pod.spec.terminationGracePeriodSeconds, 120);
    assert.equal(pod.spec.containers[0]?.lifecycle, undefined);
});

test('a Service with a grant on a Key runs as a ServiceAccount of its own with a token only the key API accepts; one without gets neither', () => {
    const name = 'svc-22222222-2222-4222-8222-222222222222';
    const plain = planServices([row()], NODE_BLOCKS);
    assert.equal(plain.some((o) => o.kind === 'ServiceAccount'), false);
    const plainPod = (plain.find((o) => o.kind === 'Deployment')?.['spec'] as { template: { spec: Record<string, unknown> } }).template.spec;
    assert.equal(plainPod['serviceAccountName'], undefined);
    assert.equal(plainPod['volumes'], undefined);

    const granted = planServices([{ ...row(), keyAccess: true }], NODE_BLOCKS);
    assert.deepEqual(granted.map((o) => o.kind), ['Namespace', 'NetworkPolicy', 'NetworkPolicy', 'ServiceAccount', 'Deployment', 'Service', 'Service'], 'the ServiceAccount before the pods that run as it');
    const account = granted.find((o) => o.kind === 'ServiceAccount');
    assert.deepEqual([account?.metadata.name, account?.metadata.namespace, account?.['automountServiceAccountToken']], [name, namespace, false]);
    assert.equal(account?.metadata.labels?.['openupstream.io/component'], 'services', 'so a withdrawn grant prunes it');
    const pod = (granted.find((o) => o.kind === 'Deployment')?.['spec'] as { template: { spec: Record<string, unknown> & { containers: Record<string, unknown>[] } } }).template.spec;
    assert.equal(pod['serviceAccountName'], name);
    assert.equal(pod['serviceAccount'], name, 'both names, so withdrawing the grant removes both');
    assert.equal(pod['automountServiceAccountToken'], false, 'still no token for the Kubernetes API');
    assert.deepEqual(pod['volumes'], [
        { name: 'openupstream-token', projected: { sources: [{ serviceAccountToken: { audience: 'openupstream-keys', expirationSeconds: 3600, path: 'token' } }] } },
    ]);
    const [container] = pod.containers;
    assert.deepEqual(container?.['volumeMounts'], [{ name: 'openupstream-token', mountPath: '/var/run/secrets/openupstream', readOnly: true }]);
    assert.deepEqual(container?.['env'], [
        { name: 'OUP_KEYS_URL', value: 'http://control-plane.project-00000000-0000-4000-8000-000000000002.svc.cluster.local:8084' },
        { name: 'OUP_KEYS_TOKEN_FILE', value: '/var/run/secrets/openupstream/token' },
    ]);
});

test('a grant on a Mail domain gives a token for the mail API, beside that for the key API with both', () => {
    const podOf = (r: ServiceRow) => {
        const objects = planServices([r], NODE_BLOCKS);
        assert.equal(objects.filter((o) => o.kind === 'ServiceAccount').length, 1);
        return (objects.find((o) => o.kind === 'Deployment')?.['spec'] as { template: { spec: { volumes: { projected: { sources: { serviceAccountToken: { audience: string; path: string } }[] } }[]; containers: { env: { name: string; value: string }[] }[] } } }).template.spec;
    };
    const tokens = (r: ServiceRow) => podOf(r).volumes[0]?.projected.sources.map((source) => [source.serviceAccountToken.audience, source.serviceAccountToken.path]);
    assert.deepEqual(tokens({ ...row(), mailAccess: true }), [['openupstream-mail', 'mail-token']]);
    assert.deepEqual(tokens({ ...row(), keyAccess: true, mailAccess: true }), [['openupstream-keys', 'token'], ['openupstream-mail', 'mail-token']]);
    assert.deepEqual(podOf({ ...row(), mailAccess: true }).containers[0]?.env, [
        { name: 'OUP_MAIL_URL', value: 'http://control-plane.project-00000000-0000-4000-8000-000000000002.svc.cluster.local:8086' },
        { name: 'OUP_MAIL_TOKEN_FILE', value: '/var/run/secrets/openupstream/mail-token' },
    ]);
});

test('the first and the last grant change the spec version, so the Service rolls; without one it is as before Keys', () => {
    const annotations = (r: ServiceRow) => planServices([r], NODE_BLOCKS).find((o) => o.kind === 'Deployment')?.metadata.annotations;
    assert.deepEqual(annotations({ ...row(), keyAccess: false }), annotations(row()));
    assert.notDeepEqual(annotations({ ...row(), keyAccess: true }), annotations(row()));
    assert.notDeepEqual(annotations({ ...row(), mailAccess: true }), annotations(row()));
    assert.notDeepEqual(annotations({ ...row(), mailAccess: true }), annotations({ ...row(), keyAccess: true }));
});

test("Service pods reach the control plane's pods on the key API's and the mail API's port only", () => {
    const policy = planServices([row()], NODE_BLOCKS).find((o) => o.metadata.name === 'service-egress');
    const rules = (policy?.['spec'] as { egress: { to: Record<string, unknown>[]; ports?: unknown }[] }).egress;
    const keys = rules.filter((rule) => JSON.stringify(rule.to).includes('control-plane'));
    assert.deepEqual(keys, [
        {
            to: [
                {
                    namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'project-00000000-0000-4000-8000-000000000002' } },
                    podSelector: { matchLabels: { 'app.kubernetes.io/name': 'control-plane' } },
                },
            ],
            ports: [{ port: 8084, protocol: 'TCP' }, { port: 8086, protocol: 'TCP' }],
        },
    ]);
});

test("a Service that lost its grant loses its ServiceAccount, after its Deployment no longer runs as it", async () => {
    const name = 'svc-22222222-2222-4222-8222-222222222222';
    const { kube, removed } = fakeKube([{ apiVersion: 'v1', kind: 'ServiceAccount', namespace, name }]);
    await reconcileServices(kube, [row()], NODE_BLOCKS);
    assert.deepEqual(removed, [`ServiceAccount ${name}`]);
    const kept = fakeKube([{ apiVersion: 'v1', kind: 'ServiceAccount', namespace, name }]);
    await reconcileServices(kept.kube, [{ ...row(), keyAccess: true }], NODE_BLOCKS);
    assert.deepEqual(kept.removed, []);
});

test("a Service's containers get its Variables and the Kubernetes Secret of the Secrets it names, not the Project's (decision 170)", () => {
    const container = (overrides: Partial<ServiceRow>) =>
        podOf(planServices([{ ...row(), ...overrides }], NODE_BLOCKS).find((o) => o.kind === 'Deployment')).spec.containers[0];
    const database = { id: '44444444-4444-4444-8444-444444444444', name: 'main' };
    const named = container({
        secrets: ['API_KEY'],
        variables: { LOG_LEVEL: 'debug', BASE_URL: 'https://x', DATABASE_URL: 'postgres://mine', PRICE: 'US$ 5, $(BASE_URL) and $$' },
        envVersion: 'e1',
        databases: [database],
    });
    assert.deepEqual(named?.envFrom, [{ secretRef: { name: 'svc-22222222-2222-4222-8222-222222222222-env' } }]);
    const env = named?.env as { name: string; value?: string }[];
    assert.deepEqual(env.slice(0, 3).map((entry) => entry.name), ['BASE_URL', 'LOG_LEVEL', 'PRICE']);
    assert.deepEqual(env[0], { name: 'BASE_URL', value: 'https://x' });
    // As given: Kubernetes would replace $(BASE_URL) and halve $$.
    assert.equal(env.find((entry) => entry.name === 'PRICE')?.value, 'US$$ 5, $$(BASE_URL) and $$$$');
    // The platform's DATABASE_URL wins, and each name is there once, as Kubernetes asks.
    assert.equal(env.filter((entry) => entry.name === 'DATABASE_URL').length, 1);
    assert.match(env.find((entry) => entry.name === 'DATABASE_URL')?.value ?? '', /^postgres:\/\/app:/);
    assert.equal(new Set(env.map((entry) => entry.name)).size, env.length);

    const none = container({ secrets: [], variables: {} });
    assert.equal(none?.envFrom, undefined, 'names no Secret: waits for none');
    assert.equal(none?.env, undefined);
});

test('a Service rolls on the version of the Secrets it names', () => {
    const annotation = (overrides: Partial<ServiceRow>) =>
        podOf(planServices([{ ...row(), ...overrides }], NODE_BLOCKS).find((o) => o.kind === 'Deployment')).metadata.annotations['openupstream.io/secrets-version'];
    assert.equal(annotation({ secrets: ['A'], envVersion: 'e1' }), 'e1');
});

test('a Service whose rollout waits for its pre-deploy Job keeps the objects it has, and a new one gets none (decision 173)', async () => {
    const name = 'svc-22222222-2222-4222-8222-222222222222';
    const other = { ...row({ id: '33333333-3333-4333-8333-333333333333', name: 'worker', port: null }) };
    // It runs already: its Deployment and Service are neither applied with the new definition nor pruned.
    const running = fakeKube([
        { apiVersion: 'apps/v1', kind: 'Deployment', namespace, name },
        { apiVersion: 'v1', kind: 'Service', namespace, name },
    ]);
    const report = await reconcileServices(running.kube, [{ ...row(), held: true }, other], NODE_BLOCKS);
    assert.deepEqual(running.removed, []);
    assert.ok(!running.applied.includes(`Deployment ${name}`) && !running.applied.includes(`Service ${name}`));
    assert.ok(running.applied.includes('Deployment svc-33333333-3333-4333-8333-333333333333'), 'the others go on');
    assert.ok(running.applied.includes(`Namespace ${namespace}`), "and so does the Project's own");
    assert.equal(report.failed.length, 0);

    // A new one: nothing of its own yet.
    const fresh = fakeKube([]);
    await reconcileServices(fresh.kube, [{ ...row(), held: true }], NODE_BLOCKS);
    assert.deepEqual(fresh.applied.filter((entry) => entry.endsWith(name)), []);
    // Once the run succeeded the row is not held, and it is applied.
    await reconcileServices(fresh.kube, [row()], NODE_BLOCKS);
    assert.ok(fresh.applied.includes(`Deployment ${name}`));
    // Whether it is held is not part of what the Deployment is compared with.
    const version = (held: boolean) =>
        planServices([{ ...row(), ...(held ? { held } : {}) }], NODE_BLOCKS).find((o) => o.kind === 'Deployment')?.metadata.annotations?.['openupstream.io/spec-version'];
    assert.equal(version(true), version(false));
});

test("a Service that names a Database with a role of its own logs in as it, with that role's password (decision 173)", () => {
    const env = (databases: ServiceRow['databases']) =>
        (podOf(planServices([{ ...row(), databases }], NODE_BLOCKS).find((o) => o.kind === 'Deployment')).spec.containers[0]?.env ?? []) as {
            name: string;
            value?: string;
            valueFrom?: { secretKeyRef: { name: string; key: string } };
        }[];
    const main = { id: '44444444-4444-4444-8444-444444444444', name: 'main' };
    const role = { id: '55555555-5555-4555-8555-555555555555', name: 'svc_api' };
    const own = env([{ ...main, access: 'own', role }]);
    assert.deepEqual(own.find((entry) => entry.name === 'OUP_DATABASE_PASSWORD_MAIN')?.valueFrom, { secretKeyRef: { name: `pg-role-${role.id}`, key: 'password' } });
    assert.match(own.find((entry) => entry.name === 'DATABASE_URL')?.value ?? '', /^postgres:\/\/svc_api:\$\(OUP_DATABASE_PASSWORD_MAIN\)@/);
    assert.match(own.find((entry) => entry.name === 'DATABASE_READ_URL_MAIN')?.value ?? '', /^postgres:\/\/svc_api:/);
    // As the owner: the Database's own Secret and user, as before.
    const owner = env([{ ...main, access: 'owner' }]);
    assert.deepEqual(owner.find((entry) => entry.name === 'OUP_DATABASE_PASSWORD_MAIN')?.valueFrom, { secretKeyRef: { name: `db-${main.id}-app`, key: 'password' } });
    assert.match(owner.find((entry) => entry.name === 'DATABASE_URL')?.value ?? '', /^postgres:\/\/app:/);
    // None named: no URL, and no password in the container.
    assert.deepEqual(env([]), []);
    // Who it logs in as is part of what the Deployment is compared with.
    const version = (databases: ServiceRow['databases']) =>
        planServices([{ ...row(), databases }], NODE_BLOCKS).find((o) => o.kind === 'Deployment')?.metadata.annotations?.['openupstream.io/spec-version'];
    assert.notEqual(version([{ ...main, access: 'own', role }]), version([{ ...main, access: 'owner' }]));
});

test("only the Services that name a Database can connect to its pods: the kind's egress leaves them out, a policy per Database lets its own in (decision 173)", async () => {
    const main = { id: '44444444-4444-4444-8444-444444444444', name: 'main' };
    const events = { id: '66666666-6666-4666-8666-666666666666', name: 'events' };
    const api = { ...row(), databases: [main, events] };
    const worker = { ...row({ id: '33333333-3333-4333-8333-333333333333', name: 'worker', port: null }), databases: [main] };
    const bare = row({ id: '99999999-9999-4999-8999-999999999999', name: 'bare' });
    const plan = planServices([api, worker, bare], NODE_BLOCKS);
    const policies = plan.filter((o) => o.kind === 'NetworkPolicy');
    // The Databases' own before the one that leaves their pods out, so no pod is cut off in between.
    assert.deepEqual(
        policies.map((o) => o.metadata.name),
        ['project-isolation', `service-database-${main.id}`, `service-database-${events.id}`, 'service-egress'],
    );
    type Spec = { podSelector: unknown; policyTypes: string[]; egress: { to: unknown[]; ports?: unknown[] }[] };
    const spec = (name: string) => policies.find((o) => o.metadata.name === name)?.['spec'] as Spec;
    assert.deepEqual(spec(`service-database-${main.id}`), {
        podSelector: {
            matchLabels: { 'openupstream.io/component': 'services' },
            // By the id a Service's pods carry anyway: no rollout to let one in or keep one out.
            matchExpressions: [{ key: 'openupstream.io/service-id', operator: 'In', values: [api.service.id, worker.service.id].sort() }],
        },
        policyTypes: ['Egress'],
        egress: [
        {
            to: [
                { podSelector: { matchLabels: { 'cnpg.io/cluster': `db-${main.id}`, 'cnpg.io/podRole': 'instance' } } },
                { podSelector: { matchExpressions: [{ key: 'cnpg.io/poolerName', operator: 'In', values: [`db-${main.id}-pooler`, `db-${main.id}-pooler-ro`] }] } },
            ],
            ports: [{ port: 5432, protocol: 'TCP' }],
        },
    ],
    });
    assert.deepEqual((spec(`service-database-${events.id}`).podSelector as { matchExpressions: { values: string[] }[] }).matchExpressions[0]?.values, [api.service.id]);
    // The Service that names none is in neither, and its kind's policy reaches the namespace's pods but a Database's.
    assert.ok(spec('service-egress').egress.some((rule) => JSON.stringify(rule.to) === JSON.stringify([{ podSelector: { matchExpressions: [{ key: 'cnpg.io/cluster', operator: 'DoesNotExist' }] } }])));
    assert.ok(!spec('service-egress').egress.some((rule) => JSON.stringify(rule.to) === JSON.stringify([{ podSelector: {} }])), 'not the whole namespace any more');

    // A Database nobody names any more: its policy goes.
    const gone = `service-database-${events.id}`;
    const { kube, removed } = fakeKube([{ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', namespace, name: gone }]);
    await reconcileServices(kube, [{ ...api, databases: [main] }, worker, bare], NODE_BLOCKS);
    assert.deepEqual(removed, [`NetworkPolicy ${gone}`]);
});

test("a Service's private name is a Kubernetes Service of its own name to its pods, on its port (decision 233)", () => {
    const services = (rows: ServiceRow[]) => planServices(rows, NODE_BLOCKS).filter((o) => o.kind === 'Service');
    const [byId, byName] = services([row()]);
    assert.equal(byName?.metadata.name, 'api');
    assert.equal(byName?.metadata.namespace, namespace);
    assert.deepEqual(byName?.['spec'], byId?.['spec'], 'the same pods and port as svc-<id>');
    assert.deepEqual(byName?.['spec'], {
        selector: { 'openupstream.io/service-id': '22222222-2222-4222-8222-222222222222' },
        ports: [{ name: 'http', port: 8080, targetPort: 'http', protocol: 'TCP' }],
    });
    assert.equal(byName?.metadata.labels?.['openupstream.io/service-id'], '22222222-2222-4222-8222-222222222222', 'pruned and held with its Service');

    assert.deepEqual(services([row({ port: null })]), [], 'a worker has neither');
    const platform = { ...row(), project: { ...project, id: '00000000-0000-4000-8000-000000000002' } };
    assert.deepEqual(
        services([platform]).map((o) => o.metadata.name),
        ['svc-22222222-2222-4222-8222-222222222222'],
        "none in the platform's Project: its namespace holds the control plane's own Services",
    );
    for (const name of ['garage-web', 'function-runner', 'database-tunnel', 'svc-x', 'db-x']) {
        assert.deepEqual(
            services([row({ name })]).map((o) => o.metadata.name),
            ['svc-22222222-2222-4222-8222-222222222222'],
            `${name} is the platform's own: never applied over`,
        );
    }
});

test("a deleted Service's private name goes with it, and one that loses its port loses the name", async () => {
    const { kube, removed } = fakeKube([
        { apiVersion: 'v1', kind: 'Service', namespace, name: 'gone' },
        { apiVersion: 'v1', kind: 'Service', namespace, name: 'api' },
    ]);
    await reconcileServices(kube, [row({ port: null })], NODE_BLOCKS);
    assert.deepEqual(removed.sort(), ['Service api', 'Service gone']);
});
