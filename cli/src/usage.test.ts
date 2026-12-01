import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ProjectUsage } from '@openupstream/sdk';
import { formatBytes, formatCpu, formatGuaranteed, formatMeasured, formatUsage } from './usage.js';

const usage: ProjectUsage = {
    measuredAt: '2026-11-17T12:00:00.000Z',
    measured: true,
    resources: [
        {
            kind: 'database',
            id: 'd1',
            name: 'main',
            cpuMillicores: { used: 12, allocated: null },
            memoryBytes: { used: 80 * 2 ** 20, allocated: 512 * 2 ** 20 },
            storageBytes: { used: 167 * 2 ** 20, allocated: 10 * 2 ** 30 },
            instances: [
                { name: '1', role: 'database', site: 'hetzner-fsn1', state: 'running', restarts: 0, startedAt: null, cpuMillicores: 10, memoryBytes: 80 * 2 ** 20, storageBytes: 167 * 2 ** 20 },
                { name: 'pooler-x', role: 'pooler', site: null, state: 'restarting', restarts: 2, startedAt: null, cpuMillicores: null, memoryBytes: null, storageBytes: null },
            ],
        },
        {
            kind: 'bucket',
            id: 'b1',
            name: 'acme-site',
            cpuMillicores: { used: null, allocated: null },
            memoryBytes: { used: null, allocated: null },
            storageBytes: { used: 2048, allocated: null },
            instances: [],
        },
    ],
};

test('bytes, CPUs, and used of what was given', () => {
    assert.deepEqual([0, 512, 1024, 2 ** 30, 1.5 * 2 ** 30, 250 * 2 ** 30].map(formatBytes), ['0 B', '512 B', '1.0 KB', '1.0 GB', '1.5 GB', '250 GB']);
    assert.equal(formatCpu(130), '0.13 CPU');
    assert.equal(formatMeasured({ used: 1024, allocated: 2048 }, formatBytes), '1.0 KB of 2.0 KB');
    assert.equal(formatMeasured({ used: 1024, allocated: null }, formatBytes), '1.0 KB');
    assert.equal(formatMeasured({ used: null, allocated: 2048 }, formatBytes), '2.0 KB allocated');
    assert.equal(formatMeasured({ used: null, allocated: null }, formatBytes), '-');
});

test('a table of the Resources, columns in line, with when it was measured', () => {
    assert.deepEqual(formatUsage(usage, 'shop', { instances: false }), [
        'KIND      NAME       CPU       MEMORY             STORAGE',
        'Database  main       0.01 CPU  80.0 MB of 512 MB  167 MB of 10.0 GB',
        'Bucket    acme-site  -         -                  2.0 KB',
        '',
        'Measured 2026-11-17T12:00:00.000Z: use now of what was given, not what is billed.',
    ]);
});

test('with instances, every running copy below its Resource', () => {
    assert.deepEqual(formatUsage(usage, 'shop', { instances: true }).slice(0, 5), [
        'KIND      NAME       CPU       MEMORY             STORAGE',
        'Database  main       0.01 CPU  80.0 MB of 512 MB  167 MB of 10.0 GB',
        '    database 1       hetzner-fsn1  running                 0.01 CPU  80.0 MB  167 MB',
        '    pooler pooler-x  not placed    restarting, 2 restarts  -         -        -',
        'Bucket    acme-site  -         -                  2.0 KB',
    ]);
});

test('the instances of all Resources share their columns', () => {
    const replica = { ...usage.resources[0]!.instances[0]!, name: 'a', role: 'replica' as const, storageBytes: null };
    const both: ProjectUsage = { ...usage, resources: [usage.resources[0]!, { ...usage.resources[0]!, kind: 'service', name: 'web', instances: [replica] }] };
    const lines = formatUsage(both, 'shop', { instances: true });
    assert.equal(lines[2], '    database 1       hetzner-fsn1  running                 0.01 CPU  80.0 MB  167 MB');
    assert.equal(lines[5], '    replica a        hetzner-fsn1  running                 0.01 CPU  80.0 MB  -');
});

test('nothing to show, and nothing measured', () => {
    assert.deepEqual(formatUsage({ ...usage, resources: [] }, 'shop', { instances: false }), ['No Resources in shop.']);
    assert.match(formatUsage({ ...usage, measured: false }, 'shop', { instances: false }).at(-1) ?? '', /not measured right now/);
});

test('CPU beyond what was given reads as a guaranteed share, not a cap (decision 192)', () => {
    assert.equal(formatGuaranteed({ used: 510, allocated: 250 }, formatCpu), '0.51 CPU, 0.25 CPU guaranteed');
    assert.equal(formatGuaranteed({ used: null, allocated: 250 }, formatCpu), '0.25 CPU guaranteed');
    assert.equal(formatGuaranteed({ used: 10, allocated: null }, formatCpu), '0.01 CPU');
    assert.equal(formatGuaranteed({ used: null, allocated: null }, formatCpu), '-');
});

test("a Postgres server's Databases below it with their own size (decision 206)", () => {
    const server: ProjectUsage = {
        ...usage,
        resources: [
            {
                ...usage.resources[0]!,
                kind: 'postgres_server',
                databases: [
                    { id: 'd1', name: 'main', storageBytes: 120 * 2 ** 20 },
                    { id: 'd2', name: 'auth', storageBytes: null },
                ],
            },
            usage.resources[1]!,
        ],
    };
    assert.deepEqual(formatUsage(server, 'shop', { instances: false }).slice(0, 5), [
        'KIND             NAME       CPU       MEMORY             STORAGE',
        'Postgres server  main       0.01 CPU  80.0 MB of 512 MB  167 MB of 10.0 GB',
        '  Database       main                                    120 MB',
        '  Database       auth                                    -',
        'Bucket           acme-site  -         -                  2.0 KB',
    ]);
    assert.deepEqual(formatUsage(server, 'shop', { instances: true }).slice(1, 6), [
        'Postgres server  main       0.01 CPU  80.0 MB of 512 MB  167 MB of 10.0 GB',
        '  Database       main                                    120 MB',
        '  Database       auth                                    -',
        '    database 1       hetzner-fsn1  running                 0.01 CPU  80.0 MB  167 MB',
        '    pooler pooler-x  not placed    restarting, 2 restarts  -         -        -',
    ]);
});

test("a Postgres server's storage beyond its Databases: its WAL and the rest (decision 207)", () => {
    const MB = 2 ** 20;
    const server = {
        ...usage.resources[0]!,
        kind: 'postgres_server' as const,
        storageBytes: { used: 691 * MB, allocated: 3 * 2 ** 30 },
        databases: [
            { id: 'd1', name: 'projectmatch', storageBytes: 12 * MB },
            { id: 'd2', name: 'auth', storageBytes: 8 * MB },
        ],
        walBytes: 577 * MB,
    };
    assert.deepEqual(formatUsage({ ...usage, resources: [server] }, 'shop', { instances: false }).slice(0, 6), [
        'KIND             NAME          CPU       MEMORY             STORAGE',
        'Postgres server  main          0.01 CPU  80.0 MB of 512 MB  691 MB of 3.0 GB',
        '  Database       projectmatch                               12.0 MB',
        '  Database       auth                                       8.0 MB',
        '  WAL                                                       577 MB',
        '  Other                                                     94.0 MB',
    ]);
    // Without the WAL measured, no rest is guessed.
    assert.equal(formatUsage({ ...usage, resources: [{ ...server, walBytes: null }] }, 'shop', { instances: false }).length, 6);
});

test("Functions in a table of their own, with their requests and CPU over the last hour (decision 218)", () => {
    const none = { used: null, allocated: null };
    const fn = (name: string, lastHour: { requests: number; cpuMs: number } | null) =>
        ({ kind: 'function', id: name, name, cpuMillicores: none, memoryBytes: none, storageBytes: none, instances: [], lastHour }) as const;
    const withFunctions: ProjectUsage = { ...usage, resources: [usage.resources[1]!, fn('router', { requests: 1200, cpuMs: 4300 }), fn('og-image', null)] };
    assert.deepEqual(formatUsage(withFunctions, 'shop', { instances: false }).slice(0, 6), [
        'KIND    NAME       CPU  MEMORY  STORAGE',
        'Bucket  acme-site  -    -       2.0 KB',
        '',
        'FUNCTION  REQUESTS (LAST HOUR)  CPU (LAST HOUR)',
        'router    1200                  4300 ms',
        'og-image  -                     -',
    ]);
    const only = formatUsage({ ...usage, resources: [fn('router', { requests: 3, cpuMs: 9 })] }, 'shop', { instances: true });
    assert.deepEqual(only.slice(0, 2), ['FUNCTION  REQUESTS (LAST HOUR)  CPU (LAST HOUR)', 'router    3                     9 ms']);
});
