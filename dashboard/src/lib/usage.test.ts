import { test } from 'node:test';
import assert from 'node:assert/strict';
import { databaseNameProblem, databaseSizes, databaseUrlVariable, formatBytes, formatCpu, formatGuaranteed, formatMeasured, groupByServer, resizeOf, serversOf, usedShare } from './usage';

test('bytes in the largest unit, CPU in CPUs', () => {
    assert.deepEqual([0, 512, 1024, 138_092_544, 2 ** 30, 1.5 * 2 ** 30, 250 * 2 ** 30, 2 ** 50].map(formatBytes), ['0 B', '512 B', '1.0 KB', '132 MB', '1.0 GB', '1.5 GB', '250 GB', '1024 TB']);
    assert.deepEqual([0, 129, 1500].map(formatCpu), ['0.00 CPU', '0.13 CPU', '1.50 CPU']);
});

test('used of allocated, with whatever is known', () => {
    assert.equal(formatMeasured({ used: 2 ** 20, allocated: 2 ** 30 }, formatBytes), '1.0 MB of 1.0 GB');
    assert.equal(formatMeasured({ used: 129, allocated: null }, formatCpu), '0.13 CPU');
    assert.equal(formatMeasured({ used: null, allocated: 200 }, formatCpu), '0.20 CPU allocated');
    assert.equal(formatMeasured({ used: null, allocated: null }, formatCpu), undefined);
    assert.deepEqual(
        [{ used: 1, allocated: 4 }, { used: 9, allocated: 4 }, { used: null, allocated: 4 }, { used: 1, allocated: null }, { used: 1, allocated: 0 }].map(usedShare),
        [0.25, 1, undefined, undefined, undefined],
    );
});

test('a Database form: sizes as whole numbers within the limits, a free DNS label as name', () => {
    assert.deepEqual(databaseSizes(' 512 ', '10'), { memoryMb: 512, storageGb: 10 });
    assert.match(String(databaseSizes('128', '10')), /at least 256/);
    assert.match(String(databaseSizes('512.5', '10')), /Memory is a whole number/);
    assert.match(String(databaseSizes('512', '0')), /Storage is a whole number/);
    assert.match(String(databaseSizes('512', '')), /Storage/);
    assert.equal(databaseNameProblem('main', [{ name: 'other' }]), undefined);
    assert.match(databaseNameProblem('Main', []) ?? '', /Lowercase/);
    assert.equal(databaseNameProblem('main', [{ name: 'main' }]), 'A Database named main exists.');
});

test('a resize sends only what changes and never shrinks storage', () => {
    const now = { memoryMb: 512, storageGb: 10 };
    assert.deepEqual(resizeOf(now, { memoryMb: 1024, storageGb: 10 }), { memoryMb: 1024 });
    assert.deepEqual(resizeOf(now, { memoryMb: 256, storageGb: 20 }), { memoryMb: 256, storageGb: 20 });
    assert.equal(resizeOf(now, { memoryMb: 512, storageGb: 5 }), 'Storage only grows: it is 10 GB now.');
    assert.equal(resizeOf(now, now), 'These are the sizes it has.');
});

test('a new tier alone is a change; the same tier is not (decision 201)', () => {
    const now = { memoryMb: 512, storageGb: 10, tier: 'development' as const };
    assert.deepEqual(resizeOf(now, { ...now, tier: 'production' }), { tier: 'production' });
    assert.equal(resizeOf(now, { ...now }), 'These are the sizes it has.');
    assert.deepEqual(resizeOf(now, { memoryMb: 1024, storageGb: 10, tier: 'development' }), { memoryMb: 1024 });
});

test("the variable with a Database's URL", () => {
    assert.equal(databaseUrlVariable('orders-eu'), 'DATABASE_URL_ORDERS_EU');
});

test('the Postgres servers of a Project, by the Databases on them (decision 189)', () => {
    assert.deepEqual(
        serversOf([
            { id: 's1', name: 'main', serverId: 's1' },
            { id: 'd2', name: 'auth', serverId: 's1' },
            { id: 'd3', name: 'other', serverId: 's2' },
            { id: 'd4', name: 'left', serverId: 's3' },
        ]),
        [
            { id: 's1', name: 'main' },
            { id: 's2', name: 'other' },
            { id: 's3', name: 'left' },
        ],
    );
});

test("the Databases under their Postgres server, named as the API names it (decision 189)", () => {
    const databases = [
        { id: 's1', name: 'main', serverId: 's1' },
        { id: 'd3', name: 'other', serverId: 's2' },
        { id: 'd2', name: 'auth', serverId: 's1' },
    ];
    // s2 kept its name after the Database it was named after was deleted; s1 is missing from the API's answer.
    assert.deepEqual(groupByServer(databases, new Map([['s2', 'first']])), [
        { id: 's1', name: 'main', databases: [databases[0], databases[2]] },
        { id: 's2', name: 'first', databases: [databases[1]] },
    ]);
});

test('CPU beyond what was given reads as a guaranteed share, not a cap (decision 192)', () => {
    assert.equal(formatGuaranteed({ used: 1400, allocated: 250 }, formatCpu), '1.40 CPU, 0.25 CPU guaranteed');
    assert.equal(formatGuaranteed({ used: null, allocated: 250 }, formatCpu), '0.25 CPU guaranteed');
    assert.equal(formatGuaranteed({ used: 129, allocated: null }, formatCpu), '0.13 CPU');
    assert.equal(formatGuaranteed({ used: null, allocated: null }, formatCpu), undefined);
});
