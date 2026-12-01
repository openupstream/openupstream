import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isResizing, millicoresOf, podCpuRequest, podMemoryRequest, podTimesOf, quantityIn, stateOf } from './kube.js';

const healthy = { instances: 2, readyInstances: 2, ready: true, memoryMb: 512, storageGb: 5 };
const wanted = { memoryMb: 512, storageGb: 5 };

test('a Database is resizing until its Cluster asks for the sizes of its row', () => {
    assert.equal(stateOf(undefined, wanted), 'provisioning');
    assert.equal(stateOf(healthy, wanted), 'ready');
    assert.equal(stateOf(healthy, { ...wanted, storageGb: 10 }), 'resizing');
    assert.equal(stateOf(healthy, { ...wanted, memoryMb: 1024 }), 'resizing');
    assert.equal(stateOf({ ...healthy, resizingVolumes: 2 }, wanted), 'resizing', 'the spec has the size, a volume is still growing');
    assert.equal(stateOf({ ...healthy, ready: false, readyInstances: 1 }, wanted), 'degraded', 'instances restarting for the new size');
    assert.equal(stateOf({ ...healthy, readyInstances: 0 }, { ...wanted, storageGb: 10 }), 'provisioning');
});

test('a server is upgrading while its Cluster runs an older major than its row, or says so (decision 216)', () => {
    assert.equal(stateOf({ ...healthy, runningVersion: 17 }, { ...wanted, postgresVersion: 18 }), 'upgrading', 'asked for, not started');
    assert.equal(stateOf({ ...healthy, readyInstances: 0, ready: false, runningVersion: 17, phase: 'Upgrading Postgres major version' }, wanted), 'upgrading');
    assert.equal(stateOf({ ...healthy, runningVersion: 18 }, { ...wanted, postgresVersion: 18 }), 'ready');
    assert.equal(stateOf(healthy, { ...wanted, postgresVersion: 18 }), 'ready', 'a Cluster that states no major is not upgrading');
    assert.equal(stateOf(undefined, { ...wanted, postgresVersion: 18 }), 'provisioning');
});

test('sizes the Cluster does not state, or in another form, never read as resizing', () => {
    assert.equal(stateOf({ instances: 2, readyInstances: 2, ready: true }, wanted), 'ready');
    assert.equal(stateOf({ ...healthy, storageGb: quantityIn('5G', 'Gi') }, { ...wanted, storageGb: 10 }), 'ready');
});

test('quantities in the form the operator writes', () => {
    assert.equal(quantityIn('512Mi', 'Mi'), 512);
    assert.equal(quantityIn('10Gi', 'Gi'), 10);
    assert.equal(quantityIn('10Gi', 'Mi'), undefined);
    assert.equal(quantityIn('1.5Gi', 'Gi'), undefined);
    assert.equal(quantityIn(undefined, 'Gi'), undefined);
});

test("a pod's memory request as the scheduler counts it: containers or the largest init container, plus overhead", () => {
    const Mi = 1024 ** 2;
    const container = (memory: string) => ({ name: 'c', resources: { requests: { memory } } });
    assert.equal(podMemoryRequest({ spec: { containers: [container('256Mi'), container('64Mi')] } }), 320 * Mi);
    assert.equal(podMemoryRequest({ spec: { containers: [container('256Mi')], initContainers: [container('512Mi')] } }), 512 * Mi);
    assert.equal(podMemoryRequest({ spec: { containers: [container('256Mi')], overhead: { memory: '64Mi' } } }), 320 * Mi, "gVisor's overhead");
    assert.equal(podMemoryRequest({ spec: { containers: [{ name: 'c' }] } }), 0);
});

test('CPU quantities in millicores', () => {
    assert.equal(millicoresOf('250m'), 250);
    assert.equal(millicoresOf('2'), 2000);
    assert.equal(millicoresOf('0.5'), 500);
    assert.equal(millicoresOf('1k'), 1_000_000);
    assert.equal(millicoresOf('1e3'), 1_000_000);
    assert.equal(millicoresOf('100u'), 1, 'rounded up, as the scheduler does');
    assert.equal(millicoresOf('0.1'), 100);
    assert.equal(millicoresOf('1Gi'), undefined);
    assert.equal(millicoresOf(''), undefined);
});

test("a pod's CPU request as the scheduler counts it", () => {
    const container = (cpu: string) => ({ name: 'c', resources: { requests: { cpu } } });
    assert.equal(podCpuRequest({ spec: { containers: [container('250m'), container('1')] } }), 1250);
    assert.equal(podCpuRequest({ spec: { containers: [container('100m')], initContainers: [container('500m')], overhead: { cpu: '10m' } } }), 510);
    assert.equal(podCpuRequest({ spec: { containers: [{ name: 'c' }] } }), 0, 'a Database before decision 151');
    const sidecar = { ...container('200m'), restartPolicy: 'Always' };
    assert.equal(podCpuRequest({ spec: { containers: [container('100m')], initContainers: [sidecar] } }), 300, 'a sidecar runs with the containers');
    assert.equal(podCpuRequest({ spec: { containers: [container('100m')], initContainers: [sidecar, container('500m')] } }), 700, 'an init container after a sidecar runs next to it');
});

test('an instance pod is resizing until its Postgres container runs with the wanted memory', () => {
    const pod = (limit: string | undefined, ...conditions: { type: string; status: string }[]) => ({
        status: {
            conditions,
            containerStatuses: [
                { name: 'postgres', ...(limit === undefined ? {} : { resources: { limits: { memory: limit } } }) },
                { name: 'plugin-barman-cloud', resources: { limits: { memory: '64Mi' } } },
            ],
        },
    });
    assert.equal(isResizing(pod('2Gi', { type: 'Ready', status: 'True' }), 2048), false, 'the form the kubelet reports');
    assert.equal(isResizing(pod('2048Mi'), 2048), false);
    assert.equal(isResizing(pod('512Mi'), 2048), true, 'right after a grow: the old limit and no condition yet');
    assert.equal(isResizing(pod('512Mi', { type: 'PodResizePending', status: 'True' }), 2048), true, 'deferred: the node has no room now');
    assert.equal(isResizing(pod('2Gi', { type: 'PodResizeInProgress', status: 'True' }), 2048), true);
    assert.equal(isResizing(pod('2Gi', { type: 'PodResizeInProgress', status: 'False' }), 2048), false);
    assert.equal(isResizing(pod(undefined), 2048), false, 'no limit reported: by its conditions');
    assert.equal(isResizing(pod('1.5Gi'), 2048), false, 'a limit in a form that is not read: by its conditions too');
    assert.equal(isResizing(pod(undefined, { type: 'PodResizePending', status: 'True' }), 2048), true);
    assert.equal(isResizing({}, 2048), false);
});

test("a pod's times: scheduled and Ready from its conditions, started once every container runs, nothing for a condition not true", () => {
    const pod = {
        metadata: { name: 'svc-1-abc', creationTimestamp: new Date('2026-11-29T12:00:00Z') },
        status: {
            conditions: [
                { type: 'PodScheduled', status: 'True', lastTransitionTime: '2026-11-29T12:00:01Z' },
                { type: 'Ready', status: 'True', lastTransitionTime: '2026-11-29T12:00:15Z' },
            ],
            containerStatuses: [
                { name: 'app', state: { running: { startedAt: '2026-11-29T12:00:10Z' } } },
                { name: 'sidecar', state: { running: { startedAt: '2026-11-29T12:00:12Z' } } },
            ],
        },
    };
    assert.deepEqual(podTimesOf(pod), {
        name: 'svc-1-abc',
        createdAt: new Date('2026-11-29T12:00:00Z'),
        scheduledAt: new Date('2026-11-29T12:00:01Z'),
        startedAt: new Date('2026-11-29T12:00:12Z'),
        readyAt: new Date('2026-11-29T12:00:15Z'),
        terminating: false,
    });
    const waiting = {
        ...pod,
        status: {
            conditions: [{ type: 'Ready', status: 'False', lastTransitionTime: '2026-11-29T12:00:01Z' }],
            containerStatuses: [pod.status.containerStatuses[0] as (typeof pod.status.containerStatuses)[0], { name: 'sidecar', state: { waiting: {} } }],
        },
    };
    const seen = podTimesOf(waiting);
    assert.deepEqual([seen.scheduledAt, seen.startedAt, seen.readyAt], [undefined, undefined, undefined]);
});

test('a new tier is resizing until the archiver comes or goes with it (decision 201)', () => {
    assert.equal(stateOf({ ...healthy, archivesWal: false }, { ...wanted, tier: 'production' }), 'resizing', 'made production, not applied yet');
    assert.equal(stateOf({ ...healthy, archivesWal: true }, { ...wanted, tier: 'development' }), 'resizing', 'made development, not applied yet');
    assert.equal(stateOf({ ...healthy, archivesWal: true }, { ...wanted, tier: 'production' }), 'ready');
    assert.equal(stateOf({ ...healthy, instances: 1, readyInstances: 1, archivesWal: false }, { ...wanted, tier: 'development' }), 'ready');
    assert.equal(stateOf(healthy, { ...wanted, tier: 'development' }), 'ready', 'a Cluster read without it: as before');
});
