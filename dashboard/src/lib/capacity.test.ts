import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NamespaceCapacity, NodeCapacity } from '@openupstream/sdk';
import { byOwner, freeOf, nodesTotal, overRequest, podsTotal, requestedShare, rowName } from './capacity';

const node = (name: string, used: number | null): NodeCapacity => ({
    name,
    site: 'site-1',
    compute: true,
    ready: true,
    cpuMillicores: { allocatable: 6000, requested: 1500, used },
    memoryBytes: { allocatable: 1000, requested: 1200, used: null },
});

const row = (namespace: string, platform: boolean, used: number | null, project: NamespaceCapacity['project'] = null): NamespaceCapacity => ({
    namespace,
    project,
    platform,
    pods: 1,
    cpuMillicores: { requested: 100, used },
    memoryBytes: { requested: 200, used },
});

test('the nodes added up; used only from the nodes that were measured, null when none was', () => {
    assert.deepEqual(nodesTotal([node('a', 800), node('b', null)], 'cpuMillicores'), { allocatable: 12_000, requested: 3000, used: 800 });
    assert.deepEqual(nodesTotal([node('a', 800), node('b', null)], 'memoryBytes'), { allocatable: 2000, requested: 2400, used: null });
    assert.deepEqual(nodesTotal([], 'cpuMillicores'), { allocatable: 0, requested: 0, used: null });
});

test('free is what is left to request, never below zero; the requested share stays within 0 and 1', () => {
    assert.equal(freeOf({ allocatable: 6000, requested: 1500, used: null }), 4500);
    assert.equal(freeOf({ allocatable: 1000, requested: 1200, used: null }), 0);
    assert.equal(requestedShare({ allocatable: 6000, requested: 1500, used: null }), 0.25);
    assert.equal(requestedShare({ allocatable: 1000, requested: 1200, used: null }), 1);
    assert.equal(requestedShare({ allocatable: 0, requested: 0, used: null }), 1);
});

test("the customers' rows apart from the platform's, each named by its Project or namespace, and added up", () => {
    const shop = row('project-1', false, 50, { id: '1', name: 'shop', accountId: 'a', accountName: 'Acme', deletedAt: null });
    const monitoring = row('monitoring', true, 300);
    const gone = row('project-2', false, null);
    const { customers, platform } = byOwner([shop, gone, monitoring]);
    assert.deepEqual(customers.map(rowName), ['shop', 'project-2']);
    assert.deepEqual(platform.map(rowName), ['monitoring']);
    assert.deepEqual(podsTotal(customers, 'cpuMillicores'), { requested: 200, used: 50 });
    assert.deepEqual(podsTotal([gone], 'memoryBytes'), { requested: 200, used: null });
});

test('using more than requested is flagged; unmeasured, or nothing requested, is not', () => {
    assert.equal(overRequest({ requested: 200, used: 300 }), true);
    assert.equal(overRequest({ requested: 200, used: 200 }), false);
    assert.equal(overRequest({ requested: 200, used: null }), false);
    assert.equal(overRequest({ requested: 0, used: 300 }), false, 'nothing requested');
});
