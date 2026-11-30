import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diskMetricsText, disksOf, parseSummary } from './disk.js';

test("each pod's ephemeral storage from the kubelet's summary; pods without it are left out", () => {
    const summary = {
        node: { nodeName: 'oup-site-1' },
        pods: [
            { podRef: { name: 'svc-a-1', namespace: 'project-p' }, 'ephemeral-storage': { usedBytes: 36864 } },
            { podRef: { name: 'starting', namespace: 'project-p' } },
            { podRef: { namespace: 'project-p' }, 'ephemeral-storage': { usedBytes: 1 } },
        ],
    };
    assert.deepEqual(disksOf(summary), [{ namespace: 'project-p', pod: 'svc-a-1', usedBytes: 36864 }]);
    assert.deepEqual(disksOf(null), []);
    assert.deepEqual(disksOf({}), []);
});

test('served as a gauge per pod', () => {
    const text = diskMetricsText([{ namespace: 'project-p', pod: 'svc-a-1', usedBytes: 36864 }]);
    assert.match(text, /^# TYPE openupstream_pod_ephemeral_storage_used_bytes gauge$/m);
    assert.match(text, /^openupstream_pod_ephemeral_storage_used_bytes\{namespace="project-p",pod="svc-a-1"\} 36864$/m);
    assert.ok(text.endsWith('\n'));
});

test('a body that is not JSON is undefined, not a throw', () => {
    assert.equal(parseSummary('{"pods": ['), undefined);
    assert.deepEqual(parseSummary('{"pods": []}'), { pods: [] });
});
