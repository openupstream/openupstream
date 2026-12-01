import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ResourceUsage } from '@openupstream/sdk';
import { componentSummary, concurrencySummary, deployCommand, formatMs, lastHourSummary, limitsSummary, originsSummary } from './functions';

test('limits and the component as people read them', () => {
    assert.deepEqual([formatMs(50), formatMs(1000), formatMs(1500), formatMs(30_000)], ['50 ms', '1 s', '1.5 s', '30 s']);
    assert.equal(limitsSummary({ memoryMb: 64, cpuMs: 50, timeoutMs: 30_000 }), 'Each request: 64 MB memory, 50 ms CPU, 30 s at most');
    assert.equal(concurrencySummary({ concurrency: 10 }), 'At most 10 requests at once per Site; one more gets 429 Too Many Requests, not billed');
    assert.equal(concurrencySummary({ concurrency: 1 }), 'At most 1 request at once per Site; one more gets 429 Too Many Requests, not billed');
    assert.equal(componentSummary({ component: `sha256:${'ab'.repeat(32)}`, sizeBytes: 2_400_000 }), 'sha256:abababababab (2.3 MB)');
    assert.equal(deployCommand({ name: 'router' }), 'oup function deploy router <file.wasm>');
});

test('origins by kind; none says nothing', () => {
    assert.equal(originsSummary({ origins: [] }), undefined);
    assert.equal(originsSummary({ origins: [{ name: 'site', kind: 'bucket', id: 'b1' }] }), 'Reaches the Bucket site at http://<name>/');
    assert.equal(
        originsSummary({
            origins: [
                { name: 'site', kind: 'bucket', id: 'b1' },
                { name: 'api', kind: 'service', id: 's1' },
                { name: 'files', kind: 'bucket', id: 'b2' },
            ],
        }),
        'Reaches the Buckets site, files and the Service api at http://<name>/',
    );
});

test("the last hour's requests and CPU time; not measured, or nothing when the usage is not read", () => {
    const usage = (lastHour: { requests: number; cpuMs: number } | null): ResourceUsage => ({
        kind: 'function',
        id: 'f1',
        name: 'router',
        cpuMillicores: { used: null, allocated: null },
        memoryBytes: { used: null, allocated: null },
        storageBytes: { used: null, allocated: null },
        instances: [],
        lastHour,
    });
    assert.equal(lastHourSummary(usage({ requests: 12_345, cpuMs: 67_890 })), 'Last hour: 12,345 requests, 67,890 ms CPU');
    assert.equal(lastHourSummary(usage({ requests: 1, cpuMs: 0 })), 'Last hour: 1 request, 0 ms CPU');
    assert.equal(lastHourSummary(usage(null)), 'Last hour: not measured');
    assert.equal(lastHourSummary(undefined), undefined);
});
