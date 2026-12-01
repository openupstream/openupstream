import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Database } from '@openupstream/sdk';
import type { DeploymentStatus, PodInfo } from './kube.js';
import { componentStateOf, instancePods, isRunning, platformComponent, platformDatabase } from './platform-report.js';
import { err, ok } from './result.js';

const deployment = (overrides: Partial<DeploymentStatus> = {}): DeploymentStatus => ({
    replicas: 2,
    generation: 3,
    observedGeneration: 3,
    updatedReplicas: 2,
    availableReplicas: 2,
    allReplicas: 2,
    specVersion: undefined,
    ...overrides,
});

const pod = (name: string, nodeName: string | undefined, overrides: Partial<PodInfo> = {}): PodInfo => ({
    name,
    nodeName,
    containers: [{ name: 'main', restartCount: 0, state: 'running' }],
    phase: 'Running',
    terminating: false,
    ...overrides,
});

const sites = new Map([
    ['node-a', 'site-1'],
    ['node-b', 'site-2'],
]);

test("a component's state is from its Deployment alone: no operator sets a spec version", () => {
    assert.equal(componentStateOf(undefined), 'absent');
    assert.equal(componentStateOf(deployment()), 'running');
    assert.equal(componentStateOf(deployment({ availableReplicas: 0 })), 'down');
    assert.equal(componentStateOf(deployment({ availableReplicas: 1 })), 'degraded');
    assert.equal(componentStateOf(deployment({ generation: 4 })), 'deploying', 'a new spec not seen yet');
    assert.equal(componentStateOf(deployment({ updatedReplicas: 1 })), 'deploying', 'a rollout under way');
    assert.equal(componentStateOf(deployment({ allReplicas: 3 })), 'deploying', 'an old pod still there while the new one is not available');
});

test('a pod runs once every container has started, and stops counting while it is deleted', () => {
    assert.equal(isRunning(pod('p', 'node-a')), true);
    assert.equal(isRunning(pod('p', 'node-a', { phase: 'Pending' })), false);
    assert.equal(isRunning(pod('p', 'node-a', { terminating: true })), false);
    assert.equal(isRunning(pod('p', 'node-a', { containers: [{ name: 'main', restartCount: 3, state: 'waiting' }] })), false);
    assert.equal(isRunning(pod('p', 'node-a', { containers: [] })), false);
});

test('a component unreadable is unknown, with its pods and their Sites still listed', () => {
    const component = platformComponent('madauth', err('connect ETIMEDOUT'), [pod('madauth-2', 'node-b'), pod('madauth-1', undefined)], sites);
    assert.deepEqual(component, {
        name: 'madauth',
        state: 'unknown',
        replicas: 0,
        availableReplicas: 0,
        instances: [
            { name: 'madauth-1', site: null, running: true },
            { name: 'madauth-2', site: 'site-2', running: true },
        ],
    });
    assert.equal(platformComponent('dashboard', ok(undefined), [], sites).state, 'absent');
    assert.deepEqual(
        [platformComponent('control-plane', ok(deployment({ availableReplicas: 1 })), [], sites)].map((each) => [each.state, each.replicas, each.availableReplicas]),
        [['degraded', 2, 1]],
    );
});

const database: Database = {
    id: '00000000-0000-4000-8000-000000000003',
    serverId: '00000000-0000-4000-8000-000000000003',
    projectId: '00000000-0000-4000-8000-000000000002',
    name: 'control-plane',
    homeSite: 'site-1',
    postgresVersion: 17,
    memoryMb: 512,
    storageGb: 5,
    autoGrow: true,
    maxStorageGb: null,
    tier: 'production',
    createdAt: '2026-10-17T00:00:00Z',
};

test("a Database's instances: the primary first, each with its Site; failed over while the primary is outside the Home site", () => {
    const at = (primary: string | undefined) => platformDatabase(database, 'ready', [pod('db-x-1', 'node-a'), pod('db-x-2', 'node-b')], primary, sites);
    const home = at('db-x-1');
    assert.equal(home.failedOver, false);
    assert.deepEqual(
        home.instances.map((each) => [each.name, each.primary, each.site]),
        [
            ['db-x-1', true, 'site-1'],
            ['db-x-2', false, 'site-2'],
        ],
    );
    const moved = at('db-x-2');
    assert.equal(moved.failedOver, true);
    assert.deepEqual(
        moved.instances.map((each) => each.name),
        ['db-x-2', 'db-x-1'],
    );
    assert.equal(at(undefined).failedOver, false, 'no primary known: nothing to say');
    assert.equal(platformDatabase(database, 'ready', [pod('db-x-1', undefined)], 'db-x-1', sites).failedOver, false, 'not scheduled yet');
});

test("a Database's instance pods leave out CloudNativePG's job pods", () => {
    assert.equal(instancePods(database), 'cnpg.io/cluster=db-00000000-0000-4000-8000-000000000003,cnpg.io/podRole=instance');
});
