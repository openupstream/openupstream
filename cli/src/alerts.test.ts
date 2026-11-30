import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ProjectAlerts } from '@openupstream/sdk';
import { formatAlerts } from './alerts.js';

const alerts: ProjectAlerts = {
    checkedAt: '2026-11-30T15:00:00.000Z',
    available: true,
    alerts: [
        {
            name: 'ServiceOutOfMemory',
            resource: { kind: 'service', id: 's1', name: 'api' },
            instance: '6856855659-swlxn',
            severity: 'warning',
            summary: 'A replica of this Service ran out of memory and was restarted',
            fix: 'Give the Service more memory.',
            since: '2026-11-30T14:05:31.000Z',
        },
        {
            name: 'JobRunOutOfMemory',
            resource: { kind: 'job', id: 'j1', name: null },
            instance: null,
            severity: 'critical',
            summary: 'A run ran out of memory',
            fix: 'Give the Job more memory.',
            since: '2026-11-30T13:00:00.000Z',
        },
    ],
};

test('each alert with its Resource, since when, what happened and the fix', () => {
    assert.deepEqual(formatAlerts(alerts, 'shop'), [
        'WARNING  ServiceOutOfMemory  Service api, instance 6856855659-swlxn  since 2026-11-30 14:05 UTC',
        '    A replica of this Service ran out of memory and was restarted',
        '    Fix: Give the Service more memory.',
        '',
        'CRITICAL  JobRunOutOfMemory  Job j1 (deleted)  since 2026-11-30 13:00 UTC',
        '    A run ran out of memory',
        '    Fix: Give the Job more memory.',
    ]);
});

test('none, and none known, read differently', () => {
    assert.deepEqual(formatAlerts({ ...alerts, alerts: [] }, 'shop'), ['No alerts in shop.']);
    assert.match(formatAlerts({ ...alerts, available: false }, 'shop')[0] ?? '', /cannot be read now/);
});
