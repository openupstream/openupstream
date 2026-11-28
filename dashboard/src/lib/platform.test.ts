import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PlatformComponent, PlatformDatabase, SiteInfo } from '@openupstream/sdk';
import { componentStateLabel, databaseInstanceLine, instanceSite, needsAttention, replicasLabel } from './platform';

const sites: SiteInfo[] = [
    { id: 'site-1', description: 'Falkenstein', default: true },
    { id: 'site-2', description: null, default: false },
];

const component = (overrides: Partial<PlatformComponent>): PlatformComponent => ({
    name: 'madauth',
    state: 'running',
    replicas: 2,
    availableReplicas: 2,
    instances: [],
    ...overrides,
});

const database = (overrides: Partial<PlatformDatabase>): PlatformDatabase => ({
    id: '00000000-0000-4000-8000-000000000003',
    name: 'control-plane',
    homeSite: 'site-1',
    memoryMb: 512,
    storageGb: 5,
    state: 'ready',
    failedOver: false,
    instances: [],
    ...overrides,
});

test("a pod's Site by its name, or unknown", () => {
    assert.equal(instanceSite({ name: 'p', site: 'site-1', running: true }, sites), 'Falkenstein · site-1');
    assert.equal(instanceSite({ name: 'p', site: 'site-2', running: true }, sites), 'site-2');
    assert.equal(instanceSite({ name: 'p', site: null, running: false }, sites), 'Site unknown');
});

test("a Database's instance: its role, its Site, and whether it runs", () => {
    assert.equal(databaseInstanceLine({ name: 'p', site: 'site-1', running: true, primary: true }, sites), 'primary in Falkenstein · site-1');
    assert.equal(databaseInstanceLine({ name: 'p', site: 'site-2', running: false, primary: false }, sites), 'standby in site-2, not running');
});

test("a component's replicas, and absent read as not deployed", () => {
    assert.equal(replicasLabel(component({ availableReplicas: 1 })), '1 of 2 available');
    assert.equal(replicasLabel(component({ state: 'absent', replicas: 0, availableReplicas: 0 })), 'not deployed');
    assert.equal(replicasLabel(component({ state: 'unknown' })), 'could not be read');
    assert.equal(componentStateLabel(component({ state: 'absent' })), 'not deployed');
    assert.equal(componentStateLabel(component({ state: 'down' })), 'down');
});

test('what needs a look: a Database not ready or failed over, a deployed component not running', () => {
    assert.deepEqual(needsAttention({ databases: [database({})], components: [component({}), component({ name: 'dashboard', state: 'absent' })] }), []);
    assert.deepEqual(
        needsAttention({
            databases: [database({ failedOver: true }), database({ name: 'auth', state: 'degraded' }), database({ name: 'billing' })],
            components: [component({ state: 'degraded' }), component({ name: 'control-plane', state: 'unknown' })],
        }),
        ['Database control-plane', 'Database auth', 'madauth', 'control-plane'],
    );
    assert.deepEqual(needsAttention({ databases: [], components: [component({ state: 'absent' })] }), ['madauth'], 'only the dashboard may be absent');
});
