import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesOf, needsWrite, podSliceOf, swapLimitOf, writesFor } from './limits.js';

const uid = '236cddd9-2f0d-4393-ae43-bc84814b0fd4';
const pod = (memory: { requests?: string; limits?: string }, runtimeClassName = 'gvisor', qosClass = 'Burstable') => ({
    metadata: { uid },
    spec: {
        runtimeClassName,
        containers: [
            {
                resources: {
                    ...(memory.requests === undefined ? {} : { requests: { memory: memory.requests, cpu: '250m' } }),
                    ...(memory.limits === undefined ? {} : { limits: { memory: memory.limits, cpu: '500m' } }),
                },
            },
        ],
    },
    status: { qosClass },
});

test('memory quantities in bytes, binary and decimal', () => {
    assert.deepEqual(['256Mi', '1Gi', '1G', '512', '64Ki'].map(bytesOf), [268435456, 1073741824, 1e9, 512, 65536]);
    assert.deepEqual(['1.5Gi', '', 'lots', undefined].map(bytesOf), [undefined, undefined, undefined, undefined]);
});

test("a gVisor pod may swap its memory limit less its request; one whose request is its limit, nothing (decision 193)", () => {
    assert.equal(swapLimitOf(pod({ requests: '128Mi', limits: '1Gi' })), 896 * 2 ** 20);
    assert.equal(swapLimitOf(pod({ requests: '256Mi', limits: '256Mi' }, 'gvisor', 'Guaranteed')), 0);
    assert.equal(swapLimitOf(pod({ limits: '256Mi' })), 0, 'a limit alone is also the request');
});

test('pods not under gVisor, or without a memory limit, are left to the kubelet', () => {
    assert.equal(swapLimitOf(pod({ requests: '128Mi', limits: '1Gi' }, 'runc')), undefined);
    assert.equal(swapLimitOf({ metadata: { uid }, spec: { containers: [{}] } }), undefined);
    assert.equal(swapLimitOf(pod({ requests: '128Mi' })), undefined);
});

test("a pod's cgroup under the systemd driver, for each QoS class", () => {
    const id = '236cddd9_2f0d_4393_ae43_bc84814b0fd4';
    assert.equal(podSliceOf('/r', uid, 'Guaranteed'), `/r/kubepods-pod${id}.slice`);
    assert.equal(podSliceOf('/r', uid, 'Burstable'), `/r/kubepods-burstable.slice/kubepods-burstable-pod${id}.slice`);
    assert.equal(podSliceOf('/r', uid, 'BestEffort'), `/r/kubepods-besteffort.slice/kubepods-besteffort-pod${id}.slice`);
    assert.equal(podSliceOf('/r', uid, undefined), undefined, 'not known yet');
});

test('written only when the cgroup holds another value, and not for a cgroup that is gone', () => {
    assert.equal(needsWrite('max\n', 0), true);
    assert.equal(needsWrite('0\n', 0), false);
    assert.equal(needsWrite('939524096', 939524096), false);
    assert.equal(needsWrite(undefined, 0), false);
    assert.deepEqual(writesFor('/r', [pod({ requests: '128Mi', limits: '1Gi' }), pod({ requests: '128Mi', limits: '1Gi' }, 'runc')]), [
        { file: '/r/kubepods-burstable.slice/kubepods-burstable-pod236cddd9_2f0d_4393_ae43_bc84814b0fd4.slice/memory.swap.max', limit: 939524096, uid },
    ]);
});
