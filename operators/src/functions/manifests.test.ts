import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FunctionRow } from '@openupstream/sdk';
import { NODE_BLOCKS, NODES } from '../testing/nodes.js';
import { COMPONENTS_URL, configText, planPolicies, runnerConfig } from './manifests.js';

const hex = 'a'.repeat(64);
const projectId = '11111111-1111-4111-8111-111111111111';
const row: FunctionRow = {
    id: 'f1111111-1111-4111-8111-111111111111',
    projectId,
    componentDigest: `sha256:${hex}`,
    memoryMb: 64,
    cpuMs: 50,
    timeoutMs: 30000,
    concurrency: 10,
    secrets: ['TOKEN', 'MODE'],
    variables: { MODE: 'from-variable', SITE_RULES: '{"a":"$HOME"}' },
    envVersion: 'v1',
    origins: [
        { name: 'site', kind: 'bucket', bucketId: 'b1', bucketName: 'shop-site' },
        { name: 'api', kind: 'service', serviceId: '55555555-5555-4555-8555-555555555555', port: 8080 },
    ],
};
const plain: FunctionRow = { ...row, id: 'f2222222-2222-4222-8222-222222222222', secrets: [], variables: {}, origins: [] };
const secrets = new Map([[row.id, { TOKEN: 's3cret', MODE: 'from-secret' }]]);

test("the runner's configuration: the component by digest, limits, environment and origins addressed as the Routes operator does", () => {
    const { config, waiting } = runnerConfig([row, plain], secrets, NODES);
    assert.deepEqual(waiting, []);
    assert.equal(config.componentsUrl, 'http://control-plane.project-00000000-0000-4000-8000-000000000002.svc.cluster.local:8085/components');
    assert.equal(COMPONENTS_URL, config.componentsUrl);
    assert.deepEqual(config.nodeAddresses, ['192.0.2.3', '198.51.100.1', '2001:db8::2', '203.0.113.2']);
    assert.deepEqual(config.functions[row.id], {
        component: `/components/${projectId}/${hex}.wasm`,
        digest: `sha256:${hex}`,
        projectId,
        memoryMb: 64,
        cpuMs: 50,
        timeoutMs: 30000,
        concurrency: 10,
        // A Variable wins over a Secret of the same name, as `env` over `envFrom`; values go in as they are.
        env: { MODE: 'from-variable', SITE_RULES: '{"a":"$HOME"}', TOKEN: 's3cret' },
        origins: {
            api: { address: `svc-55555555-5555-4555-8555-555555555555.project-${projectId}.svc.cluster.local:8080` },
            site: { address: 'garage.garage.svc.cluster.local:3902', host: 'shop-site' },
        },
    });
    assert.deepEqual(config.functions[plain.id]?.env, {});
    const limited = runnerConfig([{ ...plain, concurrency: 3 }], secrets, NODES).config.functions[plain.id];
    assert.equal(limited?.concurrency, 3, "the Function's concurrency goes to the runner as it is (decision 227)");
});

test('a Function whose Secret is not written yet waits; one naming no Secret needs none', () => {
    const { config, waiting } = runnerConfig([row, plain], new Map(), NODES);
    assert.deepEqual(waiting, [row.id]);
    assert.deepEqual(Object.keys(config.functions), [plain.id]);
});

test('a running Function that waits for its Secret keeps the entry the runner holds', () => {
    const served = runnerConfig([row, plain], secrets, NODES).config.functions;
    const { config, waiting } = runnerConfig([row, plain], new Map(), NODES, served);
    assert.deepEqual(waiting, [row.id]);
    assert.deepEqual(config.functions[row.id], served[row.id]);
});

test('the same input gives the same text, whatever the order of the rows', () => {
    const a = configText(runnerConfig([row, plain], secrets, NODES).config);
    const b = configText(runnerConfig([plain, row], secrets, [...NODES].reverse()).config);
    assert.equal(a, b);
    assert.deepEqual(JSON.parse(a).functions[row.id].origins.site.host, 'shop-site');
});

test("the runner reaches the nodes on 80 and 443 only, and a Project's origin Services admit it on their ports", () => {
    const second: FunctionRow = { ...plain, origins: [{ name: 'admin', kind: 'service', serviceId: '66666666-6666-4666-8666-666666666666', port: 9000 }] };
    const otherProject: FunctionRow = { ...plain, id: 'f3', projectId: '22222222-2222-4222-8222-222222222222' };
    const plan = planPolicies([row, second, otherProject], NODE_BLOCKS);
    assert.deepEqual(plan.map((o) => `${o.metadata.namespace}/${o.metadata.name}`), ['function-runner/function-runner-nodes', `project-${projectId}/function-origins`]);
    assert.ok(plan.every((o) => o.metadata.labels?.['openupstream.io/component'] === 'functions'));
    assert.deepEqual(plan[0]?.['spec'], {
        podSelector: { matchLabels: { 'app.kubernetes.io/name': 'function-runner' } },
        policyTypes: ['Egress'],
        egress: [
            {
                to: ['192.0.2.3/32', '198.51.100.1/32', '203.0.113.2/32', '2001:db8::2/128'].map((cidr) => ({ ipBlock: { cidr } })),
                ports: [
                    { port: 80, protocol: 'TCP' },
                    { port: 443, protocol: 'TCP' },
                ],
            },
        ],
    });
    assert.deepEqual(plan[1]?.['spec'], {
        podSelector: {
            matchExpressions: [
                { key: 'openupstream.io/service-id', operator: 'In', values: ['55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666'] },
            ],
        },
        policyTypes: ['Ingress'],
        ingress: [
            {
                from: [
                    {
                        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'function-runner' } },
                        podSelector: { matchLabels: { 'app.kubernetes.io/name': 'function-runner' } },
                    },
                ],
                ports: [
                    { port: 8080, protocol: 'TCP' },
                    { port: 9000, protocol: 'TCP' },
                ],
            },
        ],
    });
});
