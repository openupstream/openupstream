import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ResourceEvent } from '@openupstream/sdk';
import { formatEvents } from './events.js';

const event = (overrides: Partial<ResourceEvent>): ResourceEvent => ({
    id: '1',
    happenedAt: '2026-11-30T14:05:31.000Z',
    resource: { kind: 'service', id: 's1', name: 'api' },
    instance: '6856855659-swlxn',
    kind: 'out_of_memory',
    exitCode: 128,
    summary: 'The replica ran out of memory and was stopped, then restarted.',
    message: null,
    ...overrides,
});

test('each event with its Resource, instance and kind, its summary and the message if any', () => {
    assert.deepEqual(
        formatEvents([event({}), event({ id: '2', resource: { kind: 'job', id: 'j1', name: null }, instance: '29934120-5whg5', kind: 'evicted', summary: 'The run was removed by its node.', message: 'Pod ephemeral local storage usage exceeds the total limit of containers 2Gi.' })], 'shop'),
        [
            '2026-11-30 14:05:31 UTC  Service api, instance 6856855659-swlxn  out_of_memory',
            '    The replica ran out of memory and was stopped, then restarted.',
            '',
            '2026-11-30 14:05:31 UTC  Job j1 (deleted), instance 29934120-5whg5  evicted',
            '    The run was removed by its node.',
            '    Pod ephemeral local storage usage exceeds the total limit of containers 2Gi.',
        ],
    );
});

test('none', () => {
    assert.deepEqual(formatEvents([], 'shop'), ['Nothing happened to the Services and Jobs of shop in the last 30 days.']);
});
