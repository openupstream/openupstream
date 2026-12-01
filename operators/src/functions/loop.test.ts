import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FunctionRow } from '@openupstream/sdk';
import type { Kube, KubeObject, ObjectRef } from '../kube.js';
import type { ListNodes } from '../nodes.js';
import { err, ok } from '../result.js';
import { listNodes } from '../testing/nodes.js';
import { functionsPass } from './loop.js';
import { configText, runnerConfig } from './manifests.js';
import { NODES } from '../testing/nodes.js';

const projectId = '11111111-1111-4111-8111-111111111111';
const row: FunctionRow = {
    id: 'f1111111-1111-4111-8111-111111111111',
    projectId,
    componentDigest: `sha256:${'b'.repeat(64)}`,
    memoryMb: 64,
    cpuMs: 50,
    timeoutMs: 30000,
    concurrency: 10,
    secrets: ['TOKEN'],
    variables: {},
    envVersion: 'v1',
    origins: [{ name: 'api', kind: 'service', serviceId: '55555555-5555-4555-8555-555555555555', port: 8080 }],
};
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

/** A cluster with these Secrets (`namespace/name` → data) and objects of ours; records what is applied and removed. */
const cluster = (secrets: Record<string, Record<string, string>>, existing: readonly ObjectRef[] = [], failSecretRead = false) => {
    const applied: KubeObject[] = [];
    const removed: string[] = [];
    const kube: Kube = {
        apply: async (object) => {
            applied.push(object);
            return ok(undefined);
        },
        readSecret: async (namespace, name) =>
            failSecretRead && name !== 'function-runner-config' ? err({ status: 500, message: 'boom' }) : ok(secrets[`${namespace}/${name}`]),
        list: async (apiVersion, kind) => ok(existing.filter((ref) => ref.apiVersion === apiVersion && ref.kind === kind)),
        listObjects: async () => ok([]),
        read: async () => ok(undefined),
        remove: async (ref) => {
            removed.push(`${ref.kind} ${ref.namespace}/${ref.name}`);
            return ok(undefined);
        },
    };
    return { kube, applied, removed };
};

const fetchRows = (rows: FunctionRow[]) => async () => ok(rows);

test('a pass writes the configuration with the Secret values, after the policies, and prunes a policy no longer wanted', async () => {
    const { kube, applied, removed } = cluster(
        { [`project-${projectId}/fn-${row.id}-env`]: { TOKEN: b64('s3cret') } },
        [{ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', namespace: 'project-gone', name: 'function-origins' }],
    );
    const log = await functionsPass(fetchRows([row]), listNodes, kube);
    assert.equal(log.msg, 'functions pass done');
    assert.equal(log['config'], 'written');
    assert.deepEqual(applied.map((o) => `${o.kind} ${o.metadata.namespace}/${o.metadata.name}`), [
        'NetworkPolicy function-runner/function-runner-nodes',
        `NetworkPolicy project-${projectId}/function-origins`,
        'Secret function-runner/function-runner-config',
    ]);
    assert.deepEqual(removed, ['NetworkPolicy project-gone/function-origins']);
    const secret = applied.at(-1) as KubeObject & { data: Record<string, string> };
    const config = JSON.parse(Buffer.from(secret.data['functions.json'] ?? '', 'base64').toString('utf8'));
    assert.deepEqual(config.functions[row.id].env, { TOKEN: 's3cret' });
});

test('an unchanged configuration is not written again', async () => {
    const text = configText(runnerConfig([row], new Map([[row.id, { TOKEN: 's3cret' }]]), NODES).config);
    const { kube, applied } = cluster({
        [`project-${projectId}/fn-${row.id}-env`]: { TOKEN: b64('s3cret') },
        'function-runner/function-runner-config': { 'functions.json': b64(text) },
    });
    const log = await functionsPass(fetchRows([row]), listNodes, kube);
    assert.equal(log['config'], 'unchanged');
    assert.ok(!applied.some((o) => o.kind === 'Secret'));
});

test('a Function whose Secret is not written yet is left out of this pass', async () => {
    const { kube, applied } = cluster({});
    const log = await functionsPass(fetchRows([row]), listNodes, kube);
    assert.deepEqual(log['waitingForSecrets'], [row.id]);
    const secret = applied.find((o) => o.kind === 'Secret') as KubeObject & { data: Record<string, string> };
    assert.deepEqual(JSON.parse(Buffer.from(secret.data['functions.json'] ?? '', 'base64').toString('utf8')).functions, {});
});

test('nothing is applied or written without the rows, the Nodes or the Secrets', async () => {
    const failing = cluster({}, [], true);
    assert.equal((await functionsPass(fetchRows([row]), listNodes, failing.kube)).msg, "cannot read a Function's Secrets, nothing applied");
    const noNodes: ListNodes = async () => ok([]);
    assert.equal((await functionsPass(fetchRows([row]), noNodes, failing.kube)).msg, 'cannot get the Nodes, nothing applied');
    const noRows = async () => err({ kind: 'unreachable', message: 'down' } as const);
    assert.equal((await functionsPass(noRows, listNodes, failing.kube)).msg, 'cannot get the Functions');
    assert.deepEqual(failing.applied, []);
    assert.deepEqual(failing.removed, []);
});
