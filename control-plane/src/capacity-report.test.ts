import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    type CapacityInput,
    NODE_CPU_QUERY,
    NODE_MEMORY_QUERY,
    POD_CPU_CADVISOR_QUERY,
    POD_CPU_QUERY,
    POD_MEMORY_QUERY,
    capacityReport,
    measureCapacity,
} from './capacity-report.js';
import { err, ok } from './result.js';
import type { NodeLabels } from './sites.js';

const GiB = 2 ** 30;
const PLATFORM = '00000000-0000-4000-8000-000000000002';
const SHOP = '11111111-1111-4111-8111-111111111111';
const BLOG = '22222222-2222-4222-8222-222222222222';
const GONE = '33333333-3333-4333-8333-333333333333';
const OLD = '44444444-4444-4444-8444-444444444444';
const EMPTY = '55555555-5555-4555-8555-555555555555';

const labels = (name: string, site: string | undefined, compute: boolean): NodeLabels => ({
    name,
    site,
    compute,
    default: false,
    createdAt: '2026-11-01T00:00:00Z',
    quorumOnly: !compute,
    ready: true,
});

const input = (overrides: Partial<CapacityInput> = {}): CapacityInput => ({
    measuredAt: new Date('2026-11-29T12:00:00Z'),
    allocation: {
        nodes: [
            { name: 'node-b', cpuMillicores: 6000, memoryBytes: 10 * GiB },
            { name: 'node-a', cpuMillicores: 6000, memoryBytes: 10 * GiB },
            { name: 'node-q', cpuMillicores: 2000, memoryBytes: 4 * GiB },
        ],
        pods: [
            { namespace: `project-${SHOP}`, name: 'svc-1', nodeName: 'node-a', cpuMillicores: 500, memoryBytes: 1 * GiB },
            { namespace: `project-${SHOP}`, name: 'svc-2', nodeName: 'node-b', cpuMillicores: 500, memoryBytes: 1 * GiB },
            { namespace: `project-${PLATFORM}`, name: 'cp-1', nodeName: 'node-a', cpuMillicores: 100, memoryBytes: 2 * GiB },
            { namespace: 'monitoring', name: 'prometheus-0', nodeName: 'node-b', cpuMillicores: 200, memoryBytes: 3 * GiB },
            { namespace: `project-${GONE}`, name: 'svc-old', nodeName: 'node-q', cpuMillicores: 10, memoryBytes: GiB / 4 },
            { namespace: `project-${SHOP}`, name: 'svc-3', nodeName: undefined, cpuMillicores: 500, memoryBytes: 1 * GiB },
            { namespace: `project-${OLD}`, name: 'database-tunnel-1', nodeName: 'node-q', cpuMillicores: 20, memoryBytes: GiB / 8 },
        ],
    },
    labels: [labels('node-a', 'site-1', true), labels('node-b', 'site-2', true), labels('node-q', 'site-3', false)],
    projects: [
        { id: SHOP, name: 'shop', accountId: 'acc-z', accountName: 'Zeta', deletedAt: null },
        { id: BLOG, name: 'blog', accountId: 'acc-a', accountName: 'Alpha', deletedAt: null },
        { id: PLATFORM, name: 'platform', accountId: 'acc-p', accountName: 'platform', deletedAt: null },
        // Deleted: one whose tunnel still runs, one with nothing left running.
        { id: OLD, name: 'old-shop', accountId: 'acc-a', accountName: 'Alpha', deletedAt: new Date('2026-11-29T09:24:02Z') },
        { id: EMPTY, name: 'empty', accountId: 'acc-a', accountName: 'Alpha', deletedAt: new Date('2026-11-29T08:00:00Z') },
    ],
    platformProjectId: PLATFORM,
    sites: [{ id: 'site-1', description: null, default: true }],
    measurements: {
        podCpuCores: new Map([
            [`project-${SHOP}/svc-1`, 0.05],
            [`project-${SHOP}/svc-2`, 0.025],
            ['monitoring/prometheus-0', 0.1],
        ]),
        podMemoryBytes: new Map([
            [`project-${SHOP}/svc-1`, 300],
            ['monitoring/prometheus-0', 5000],
        ]),
        nodeCpuCores: new Map([
            ['node-a', 0.8534],
            ['node-b', 0.7],
        ]),
        nodeMemoryBytes: new Map([['node-a', 5_500_000_000]]),
    },
    ...overrides,
});

test("each node: allocatable, its pods' requests, the machine's use", () => {
    const report = capacityReport(input());
    assert.equal(report.measuredAt, '2026-11-29T12:00:00.000Z');
    assert.equal(report.measured, true);
    assert.deepEqual(report.nodes, [
        {
            name: 'node-a',
            site: 'site-1',
            compute: true,
            ready: true,
            cpuMillicores: { allocatable: 6000, requested: 600, used: 853 },
            memoryBytes: { allocatable: 10 * GiB, requested: 3 * GiB, used: 5_500_000_000 },
        },
        {
            name: 'node-b',
            site: 'site-2',
            compute: true,
            ready: true,
            cpuMillicores: { allocatable: 6000, requested: 700, used: 700 },
            memoryBytes: { allocatable: 10 * GiB, requested: 4 * GiB, used: null },
        },
        {
            name: 'node-q',
            site: 'site-3',
            compute: false,
            ready: true,
            cpuMillicores: { allocatable: 2000, requested: 30, used: null },
            memoryBytes: { allocatable: 4 * GiB, requested: GiB / 4 + GiB / 8, used: null },
        },
    ]);
});

test('live customer Projects by Account and name, those without pods too, then deleted ones that still run something, then the platform', () => {
    const report = capacityReport(input());
    assert.deepEqual(
        report.namespaces.map((row) => [row.namespace, row.project?.name ?? null, row.platform, row.pods, row.cpuMillicores, row.memoryBytes]),
        [
            [`project-${BLOG}`, 'blog', false, 0, { requested: 0, used: 0 }, { requested: 0, used: 0 }],
            [`project-${SHOP}`, 'shop', false, 3, { requested: 1500, used: 75 }, { requested: 3 * GiB, used: 300 }],
            [`project-${OLD}`, 'old-shop', false, 1, { requested: 20, used: 0 }, { requested: GiB / 8, used: 0 }],
            [`project-${GONE}`, null, false, 1, { requested: 10, used: 0 }, { requested: GiB / 4, used: 0 }],
            [`project-${PLATFORM}`, 'platform', true, 1, { requested: 100, used: 0 }, { requested: 2 * GiB, used: 0 }],
            ['monitoring', null, true, 1, { requested: 200, used: 100 }, { requested: 3 * GiB, used: 5000 }],
        ],
    );
    assert.deepEqual(report.namespaces[1]?.project, { id: SHOP, name: 'shop', accountId: 'acc-z', accountName: 'Zeta', deletedAt: null });
    assert.equal(report.namespaces[2]?.project?.deletedAt, '2026-11-29T09:24:02.000Z');
    assert.ok(!report.namespaces.some((row) => row.namespace === `project-${EMPTY}`), 'a deleted Project with nothing running is left out');
});

test('without Prometheus every use is null and the requests are still there', () => {
    const report = capacityReport(input({ measurements: undefined }));
    assert.equal(report.measured, false);
    assert.deepEqual(report.nodes[0]?.cpuMillicores, { allocatable: 6000, requested: 600, used: null });
    assert.deepEqual(report.namespaces[1]?.memoryBytes, { requested: 3 * GiB, used: null });
});

test("the largest new Database: its Home site's node and a node in another compute Site, capped by their CPU", () => {
    // node-a has 7 GiB left, node-b 6 GiB; quorum-only node-q does not count.
    assert.deepEqual(capacityReport(input()).largestDatabase, [
        { site: 'site-1', memoryBytes: 6 * GiB },
        { site: 'site-2', memoryBytes: 6 * GiB },
    ]);
    // 500m CPU left on node-b covers 2 GiB of a Database's memory (250m per GiB).
    const busy = input();
    const crowded = capacityReport({
        ...busy,
        allocation: { ...busy.allocation, pods: [...busy.allocation.pods, { namespace: 'x', name: 'cpu-hog', nodeName: 'node-b', cpuMillicores: 4800, memoryBytes: 0 }] },
    });
    assert.deepEqual(crowded.largestDatabase, [
        { site: 'site-1', memoryBytes: 2 * GiB },
        { site: 'site-2', memoryBytes: 2 * GiB },
    ]);
});

test('a compute node that is not Ready adds no room: with it gone, its Site has none and the other no standby', () => {
    const report = capacityReport(input({ labels: [labels('node-a', 'site-1', true), { ...labels('node-b', 'site-2', true), ready: false }, labels('node-q', 'site-3', false)] }));
    assert.equal(report.nodes[1]?.ready, false);
    assert.deepEqual(report.largestDatabase, [{ site: 'site-1', memoryBytes: 7 * GiB }]);
});

test('a single compute Site: its Databases have no standby, so what its node has left', () => {
    const report = capacityReport(
        input({ labels: [labels('node-a', 'site-1', true), labels('node-b', undefined, false), labels('node-q', 'site-3', false)] }),
    );
    assert.deepEqual(report.largestDatabase, [{ site: 'site-1', memoryBytes: 7 * GiB }]);
});

test("measureCapacity reads the queries by pod and by node, cAdvisor's CPU where the agent has none, and fails when one does", async () => {
    const answers: Record<string, { labels: Record<string, string>; value: number }[]> = {
        [POD_CPU_QUERY]: [{ labels: { namespace: 'n', pod: 'p' }, value: 0.5 }, { labels: { pod: 'no-namespace' }, value: 1 }],
        [POD_CPU_CADVISOR_QUERY]: [{ labels: { namespace: 'n', pod: 'p' }, value: 0.6 }, { labels: { namespace: 'garage', pod: 'garage-2' }, value: 0.01 }],
        [POD_MEMORY_QUERY]: [{ labels: { namespace: 'n', pod: 'p' }, value: 100 }],
        [NODE_CPU_QUERY]: [{ labels: { nodename: 'node-a' }, value: 1.5 }, { labels: { nodename: 'node-b' }, value: Number.NaN }],
        [NODE_MEMORY_QUERY]: [{ labels: { nodename: 'node-a' }, value: 2000 }],
    };
    const measured = await measureCapacity(async (query) => ok(answers[query] ?? []));
    assert.ok(measured.ok);
    assert.deepEqual(new Map(measured.value.podCpuCores), new Map([['n/p', 0.5], ['garage/garage-2', 0.01]]));
    assert.deepEqual([...measured.value.podMemoryBytes], [['n/p', 100]]);
    assert.deepEqual([...measured.value.nodeCpuCores], [['node-a', 1.5]]);
    assert.deepEqual([...measured.value.nodeMemoryBytes], [['node-a', 2000]]);
    const down = await measureCapacity(async (query) => (query === NODE_MEMORY_QUERY ? err('connect ECONNREFUSED') : ok([])));
    assert.deepEqual(down, err('connect ECONNREFUSED'));
});
