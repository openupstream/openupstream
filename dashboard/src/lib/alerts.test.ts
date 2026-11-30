import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CustomerAlert } from '@openupstream/sdk';
import { alertCounts, alertTitle, alertsLabel, resourceLabel, resourceSection } from './alerts';

const alert = (resource: CustomerAlert['resource']): Pick<CustomerAlert, 'resource'> => ({ resource });

test('alerts in words; an unknown one as it is named', () => {
    assert.equal(alertTitle('ServiceOutOfMemory'), 'Out of memory');
    assert.equal(alertTitle('PostgresServerStorageAtMaximum'), 'Storage nearly full and not growing');
    assert.equal(alertTitle('SomethingNew'), 'SomethingNew');
});

test('the Resource by kind and name, a gone one by its id, and the section that shows it', () => {
    assert.equal(resourceLabel(alert({ kind: 'service', id: 's1', name: 'api' })), 'Service api');
    assert.equal(resourceLabel(alert({ kind: 'postgres_server', id: 'p1', name: null })), 'Postgres server p1 (deleted)');
    assert.equal(resourceSection(alert({ kind: 'postgres_server', id: 'p1', name: 'main' })), 'databases');
    assert.equal(resourceSection(alert({ kind: 'job', id: 'j1', name: 'nightly' })), 'jobs');
});

test('counted per Resource', () => {
    const counts = alertCounts([alert({ kind: 'service', id: 's1', name: 'api' }), alert({ kind: 'service', id: 's1', name: 'api' }), alert({ kind: 'job', id: 'j1', name: 'n' })]);
    assert.equal(counts.get('service/s1'), 2);
    assert.equal(counts.get('job/j1'), 1);
    assert.equal(counts.get('service/s2'), undefined);
    assert.deepEqual([alertsLabel(1), alertsLabel(3)], ['1 alert', '3 alerts']);
});
