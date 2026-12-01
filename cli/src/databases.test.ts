import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseDetails } from '@openupstream/sdk';
import { formatDatabases, formatServers, growthOf, growthSettings, planRestore, postgresVersionFrom, tierFrom } from './databases.js';

const orders: DatabaseDetails = {
    id: '55555555-5555-4555-8555-555555555555',
    projectId: '11111111-1111-4111-8111-111111111111',
    name: 'orders',
    homeSite: 'ovh-lim',
    memoryMb: 1024,
    storageGb: 20,
    autoGrow: true,
    maxStorageGb: null,
    tier: 'production',
    postgresVersion: 18,
    createdAt: '2026-11-01T00:00:00Z',
    state: 'ready',
    connection: { host: 'db-x-pooler', port: 5432, database: 'app', user: 'app' },
};

test('a live source by name or id: its size and Home site unless the flags say otherwise', () => {
    assert.deepEqual(planRestore([orders], { source: 'orders', name: 'orders-copy', time: '2026-11-10T09:30:00Z' }), {
        ok: true,
        input: {
            name: 'orders-copy',
            memoryMb: 1024,
            storageGb: 20,
            homeSite: 'ovh-lim',
            restoreFrom: { databaseId: orders.id, targetTime: '2026-11-10T09:30:00Z' },
        },
    });
    const byId = planRestore([orders], { source: orders.id, name: 'copy', storageGb: 40, homeSite: 'hetzner-fsn1' });
    assert.deepEqual(byId, {
        ok: true,
        input: { name: 'copy', memoryMb: 1024, storageGb: 40, homeSite: 'hetzner-fsn1', restoreFrom: { databaseId: orders.id } },
    });
});

test('a deleted source: by its id, with --storage', () => {
    const deletedId = '66666666-6666-4666-8666-666666666666';
    assert.equal(planRestore([orders], { source: 'gone', name: 'copy' }).ok, false);
    assert.equal(planRestore([orders], { source: deletedId, name: 'copy' }).ok, false);
    assert.deepEqual(planRestore([orders], { source: deletedId, name: 'copy', storageGb: 5 }), {
        ok: true,
        input: { name: 'copy', memoryMb: 256, storageGb: 5, restoreFrom: { databaseId: deletedId } },
    });
});

test('--time needs its zone', () => {
    assert.equal(planRestore([orders], { source: 'orders', name: 'copy', time: '2026-11-10 09:30' }).ok, false);
    assert.equal(planRestore([orders], { source: 'orders', name: 'copy', time: '2026-11-10T09:30:00' }).ok, false);
    assert.equal(planRestore([orders], { source: 'orders', name: 'copy', time: '2026-11-10T10:30:00+01:00' }).ok, true);
});

test('the list shows what a Database was restored from', () => {
    const [line] = formatDatabases([{ ...orders, restoredFrom: { databaseId: 'abc', targetTime: '2026-11-10T09:30:00.000Z' } }]);
    assert.match(line ?? '', /^orders\s+ready\s+ovh-lim\s+production\s+PG 18\s+1024 MB\s+20 GB  auto\s+restored from abc at 2026-11-10T09:30:00.000Z$/);
});

test('auto-grow: auto, with a maximum, or manual', () => {
    assert.equal(growthOf(orders), 'auto');
    assert.equal(growthOf({ autoGrow: true, maxStorageGb: 40 }), 'auto ≤ 40 GB');
    assert.equal(growthOf({ autoGrow: false, maxStorageGb: 40 }), 'manual');
});

test('the growth flags become the settings they name, nothing else', () => {
    assert.deepEqual(growthSettings({}), { ok: true, settings: {} });
    assert.deepEqual(growthSettings({ 'max-storage': '40' }), { ok: true, settings: { maxStorageGb: 40 } });
    assert.deepEqual(growthSettings({ 'no-max-storage': true, 'auto-grow': true }), { ok: true, settings: { autoGrow: true, maxStorageGb: null } });
    assert.deepEqual(growthSettings({ 'no-auto-grow': true }), { ok: true, settings: { autoGrow: false } });
    assert.equal(growthSettings({ 'max-storage': '40', 'no-max-storage': true }).ok, false);
    assert.equal(growthSettings({ 'auto-grow': true, 'no-auto-grow': true }).ok, false);
    assert.equal(growthSettings({ 'max-storage': '2.5' }).ok, false);
});

test('oup pg server list: one line per server, with its tier, sizes, growth and Databases', () => {
    const server = {
        id: '5d1c2a33-90b4-4c8f-8f3e-6c2b9d0e7f44',
        projectId: 'p',
        name: 'main',
        homeSite: 'hetzner-fsn1',
        memoryMb: 512,
        storageGb: 4,
        autoGrow: true,
        maxStorageGb: null,
        tier: 'development' as const,
        postgresVersion: 17,
        createdAt: '2026-11-29T00:00:00Z',
        databases: [
            { id: 'a', name: 'main' },
            { id: 'b', name: 'auth' },
        ],
    };
    assert.deepEqual(formatServers([server]), ['main                     hetzner-fsn1  development PG 17    512 MB    4 GB  auto          main, auth']);
});

test('--tier: production or development, also prod and dev; nothing else (decision 201)', () => {
    assert.deepEqual(tierFrom(undefined), { ok: true, tier: undefined });
    assert.deepEqual(tierFrom('dev'), { ok: true, tier: 'development' });
    assert.deepEqual(tierFrom('production'), { ok: true, tier: 'production' });
    assert.equal(tierFrom('staging').ok, false);
});

test('--postgres-version: a major number, which the API checks; nothing else (decision 216)', () => {
    assert.deepEqual(postgresVersionFrom(undefined), { ok: true, version: undefined });
    assert.deepEqual(postgresVersionFrom('18'), { ok: true, version: 18 });
    assert.deepEqual(postgresVersionFrom('20'), { ok: true, version: 20 }, 'a major this CLI does not know yet');
    for (const wrong of ['18.1', 'latest', '', '018', 'v18']) {
        assert.equal(postgresVersionFrom(wrong).ok, false, wrong);
    }
});
