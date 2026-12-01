import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseAllDocuments } from 'yaml';
import { COMPONENTS_PORT, CONTROL_PLANE_NAME, PLATFORM, projectNamespace } from '@openupstream/sdk';
import { RUNNER_CONFIG_KEY, RUNNER_CONFIG_SECRET, RUNNER_NAMESPACE, RUNNER_POD_LABELS } from './functions/manifests.js';
import { EGRESS_EXCEPT_V4, EGRESS_EXCEPT_V6, INGRESS_NAMESPACE, INGRESS_POD_LABELS, INGRESS_POD_PORTS, LABELS, MONITORING_NAMESPACE, PROMETHEUS_POD_LABELS } from './kubernetes.js';
import { FUNCTION_RUNNER, GARAGE_WEB } from './routes/manifests.js';

// The Functions runner's manifest (infra/function-runner) copies what a
// Service's egress policy allows from this package; these tests keep the
// copies in step (decision 159).
type Peer = {
    readonly ipBlock?: { readonly cidr: string; readonly except?: readonly string[] };
    readonly namespaceSelector?: {
        readonly matchLabels?: Record<string, string>;
        readonly matchExpressions?: readonly { readonly key: string; readonly operator: string; readonly values?: readonly string[] }[];
    };
    readonly podSelector?: { readonly matchLabels: Record<string, string> };
};
type Rule = { readonly to?: readonly Peer[]; readonly from?: readonly Peer[]; readonly ports?: readonly { readonly port: number }[] };
type Manifest = {
    readonly kind: string;
    readonly metadata: { readonly name: string; readonly namespace?: string };
    readonly spec: Record<string, unknown>;
};

const manifests = parseAllDocuments(readFileSync(new URL('../../infra/function-runner/function-runner.yaml', import.meta.url), 'utf8')).map(
    (document) => document.toJS() as Manifest,
);
const policy = (name: string) => {
    const found = manifests.find((m) => m.kind === 'NetworkPolicy' && m.metadata.name === name);
    assert.ok(found, `no NetworkPolicy ${name}`);
    return found.spec as { readonly egress?: readonly Rule[]; readonly ingress?: readonly Rule[] };
};
const namespaceOf = (peer: Peer | undefined) => peer?.namespaceSelector?.matchLabels?.['kubernetes.io/metadata.name'];

test("the runner's egress leaves out the same ranges as a Service's", () => {
    const blocks = (policy('function-runner-egress').egress ?? []).flatMap((rule) => rule.to ?? []).flatMap((peer) => (peer.ipBlock ? [peer.ipBlock] : []));
    assert.deepEqual(blocks.find((block) => block.cidr === '0.0.0.0/0')?.except, EGRESS_EXCEPT_V4);
    assert.deepEqual(blocks.find((block) => block.cidr === '::/0')?.except, EGRESS_EXCEPT_V6);
});

test("the runner reaches Traefik's pods on their ports and Garage's website endpoint", () => {
    const egress = policy('function-runner-egress').egress ?? [];
    const traefik = egress.find((rule) => namespaceOf(rule.to?.[0]) === INGRESS_NAMESPACE);
    assert.deepEqual(traefik?.to?.[0]?.podSelector?.matchLabels, INGRESS_POD_LABELS);
    assert.deepEqual(traefik?.ports?.map((p) => p.port), [...INGRESS_POD_PORTS]);
    const garage = egress.find((rule) => namespaceOf(rule.to?.[0]) === 'garage');
    assert.deepEqual(garage?.ports?.map((p) => p.port), [GARAGE_WEB.port]);
});

test('only Traefik reaches the runner', () => {
    const ingress = policy('function-runner-ingress').ingress ?? [];
    assert.equal(ingress.length, 1);
    assert.equal(namespaceOf(ingress[0]?.from?.[0]), INGRESS_NAMESPACE);
    assert.deepEqual(ingress[0]?.from?.[0]?.podSelector?.matchLabels, INGRESS_POD_LABELS);
});

test("the runner reaches the control plane's components port and the pods of customer Projects, not the platform's", () => {
    const egress = policy('function-runner-egress').egress ?? [];
    const controlPlane = egress.find((rule) => namespaceOf(rule.to?.[0]) === projectNamespace(PLATFORM.project.id));
    assert.deepEqual(controlPlane?.to?.[0]?.podSelector?.matchLabels, { 'app.kubernetes.io/name': CONTROL_PLANE_NAME });
    assert.deepEqual(controlPlane?.ports?.map((p) => p.port), [COMPONENTS_PORT]);
    const projects = egress.find((rule) => rule.to?.[0]?.namespaceSelector?.matchExpressions !== undefined);
    assert.deepEqual(projects?.to?.[0]?.namespaceSelector?.matchExpressions, [
        { key: LABELS.projectId, operator: 'Exists' },
        { key: 'kubernetes.io/metadata.name', operator: 'NotIn', values: [projectNamespace(PLATFORM.project.id)] },
    ]);
    assert.equal(projects?.ports, undefined, "a Service origin's port is its own");
});

test('the manifest leaves the runner configuration to platform.sh and the operator, and mounts it as a Secret', () => {
    assert.equal(manifests.filter((m) => m.kind === 'ConfigMap' || m.kind === 'Secret').length, 0, 'applying it again must not empty function-runner-config');
    const deployment = manifests.find((m) => m.kind === 'Deployment') as unknown as {
        metadata: { namespace: string };
        spec: { template: { metadata: { labels: Record<string, string> }; spec: { volumes: { name: string; secret?: { secretName: string } }[]; containers: { env: { name: string; value: string }[] }[] } } };
    };
    assert.equal(deployment.metadata.namespace, RUNNER_NAMESPACE);
    assert.deepEqual(deployment.spec.template.metadata.labels, RUNNER_POD_LABELS);
    assert.deepEqual(deployment.spec.template.spec.volumes.find((v) => v.name === 'config')?.secret, { secretName: RUNNER_CONFIG_SECRET });
    assert.equal(deployment.spec.template.spec.containers[0]?.env.find((e) => e.name === 'FUNCTIONS_CONFIG')?.value, `/config/${RUNNER_CONFIG_KEY}`);
    const service = manifests.find((m) => m.kind === 'Service');
    assert.equal(`${service?.metadata.name}.${service?.metadata.namespace}.svc.cluster.local`, FUNCTION_RUNNER.host);
    assert.deepEqual((service?.spec['ports'] as { port: number }[])[0]?.port, FUNCTION_RUNNER.port);
});

test("the runner's memory pool fits below its memory limit, with room for the runner itself (decision 227)", () => {
    const deployment = manifests.find((m) => m.kind === 'Deployment') as unknown as {
        spec: {
            replicas: number;
            template: { spec: { containers: { env: { name: string; value: string }[]; resources: { limits: { memory: string }; requests: { memory: string } } }[] } };
        };
    };
    const container = deployment.spec.template.spec.containers[0];
    assert.equal(container?.resources.limits.memory, '2Gi');
    assert.equal(container?.resources.requests.memory, '2Gi', 'requested in full, so the node holds the pool');
    assert.equal(container?.env.find((e) => e.name === 'MEMORY_POOL_MB')?.value, '1536');
    assert.equal(deployment.spec.replicas, 2, 'one replica per compute Site, not scaled');
});

test("only Prometheus's pods reach the runner's metrics port, which is not the request port (decision 218)", () => {
    const deployment = manifests.find((m) => m.kind === 'Deployment') as unknown as {
        spec: { template: { spec: { containers: { env: { name: string; value: string }[]; ports: { name: string; containerPort: number }[] }[] } } };
    };
    const container = deployment.spec.template.spec.containers[0];
    const metricsPort = container?.ports.find((p) => p.name === 'metrics')?.containerPort;
    assert.equal(metricsPort, 9090);
    assert.equal(container?.env.find((e) => e.name === 'METRICS_LISTEN')?.value, `0.0.0.0:${metricsPort}`);
    assert.notEqual(container?.env.find((e) => e.name === 'LISTEN')?.value, `0.0.0.0:${metricsPort}`);
    const ingress = policy('metrics-from-prometheus').ingress ?? [];
    assert.equal(ingress.length, 1);
    assert.equal(namespaceOf(ingress[0]?.from?.[0]), MONITORING_NAMESPACE);
    assert.deepEqual(ingress[0]?.from?.[0]?.podSelector?.matchLabels, PROMETHEUS_POD_LABELS);
    assert.deepEqual(ingress[0]?.ports?.map((p) => p.port), [metricsPort]);
});
