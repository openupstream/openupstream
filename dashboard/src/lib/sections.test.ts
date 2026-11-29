import assert from 'node:assert/strict';
import { test } from 'node:test';
import { instancesSummary, sectionOf } from './sections';

test("the section is the one the address's fragment names, else the overview", () => {
    assert.equal(sectionOf('#services'), 'services');
    assert.equal(sectionOf('#domains'), 'domains');
    assert.equal(sectionOf(''), 'overview');
    assert.equal(sectionOf('#overview'), 'overview');
    assert.equal(sectionOf('#nothing'), 'overview');
    assert.equal(sectionOf('services'), 'overview');
});

test('instances are counted per state; one that failed, is restarting or has restarted needs a look', () => {
    const instance = (state: 'starting' | 'running' | 'restarting' | 'succeeded' | 'failed', restarts = 0) => ({ state, restarts });
    assert.deepEqual(instancesSummary([instance('running'), instance('running')]), { text: '2 running', attention: false });
    assert.deepEqual(instancesSummary([instance('running'), instance('starting'), instance('running')]), { text: '2 running, 1 starting', attention: false });
    assert.deepEqual(instancesSummary([instance('running'), instance('restarting')]), { text: '1 running, 1 restarting', attention: true });
    assert.deepEqual(instancesSummary([instance('succeeded'), instance('failed')]), { text: '1 succeeded, 1 failed', attention: true });
    assert.deepEqual(instancesSummary([instance('running', 1)]), { text: '1 running, 1 restart', attention: true });
    assert.deepEqual(instancesSummary([instance('running', 2), instance('running', 1)]), { text: '2 running, 3 restarts', attention: true });
    assert.deepEqual(instancesSummary([instance('succeeded')]), { text: '1 succeeded', attention: false });
});
