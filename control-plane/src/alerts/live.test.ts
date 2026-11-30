import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PrometheusAlert } from '../prometheus.js';
import { customerAlerts, resourceKey } from './live.js';

const project = '8b941c47-018a-4de6-92b6-95d8b6a85022';
const other = '11111111-1111-4111-8111-111111111111';
const service = '23c8c43b-9eed-4b43-acc1-5174ee058c46';
const job = 'e44a2fcd-9fee-4f0c-a1f7-0ba5a75ca0c6';
const names = new Map([[resourceKey('service', service), 'api']]);

const alert = (labels: Record<string, string>, overrides: Partial<PrometheusAlert> = {}): PrometheusAlert => ({
    labels: { owner: 'customer', severity: 'warning', namespace: `project-${project}`, ...labels },
    annotations: { summary: 'A replica ran out of memory', fix: 'Give it more memory' },
    state: 'firing',
    activeAt: '2026-11-30T14:00:00.123456789Z',
    ...overrides,
});

test("the Project's firing customer alerts, with the Resource's name and the instance", () => {
    const alerts = customerAlerts(
        [alert({ alertname: 'ServiceOutOfMemory', resource_kind: 'service', resource_id: service, pod: `svc-${service}-6856855659-swlxn` })],
        project,
        names,
    );
    assert.deepEqual(alerts, [
        {
            name: 'ServiceOutOfMemory',
            resource: { kind: 'service', id: service, name: 'api' },
            instance: '6856855659-swlxn',
            severity: 'warning',
            summary: 'A replica ran out of memory',
            fix: 'Give it more memory',
            since: '2026-11-30T14:00:00.123Z',
        },
    ]);
});

test("platform alerts, pending ones, other Projects' and those without a Resource are left out", () => {
    const alerts = customerAlerts(
        [
            alert({ alertname: 'NodeMemoryAbove80Percent', owner: 'platform', resource_kind: 'service', resource_id: service }),
            alert({ alertname: 'ServiceMemoryNearLimit', resource_kind: 'service', resource_id: service }, { state: 'pending' }),
            alert({ alertname: 'ServiceRestarting', resource_kind: 'service', resource_id: service, namespace: `project-${other}` }),
            alert({ alertname: 'ServiceRestarting', resource_kind: 'bucket-ish', resource_id: service }),
            alert({ alertname: 'ServiceRestarting', resource_kind: 'service', resource_id: 'not-an-id' }),
        ],
        project,
        names,
    );
    assert.deepEqual(alerts, []);
});

test('a Resource that is gone has no name; newest first', () => {
    const alerts = customerAlerts(
        [
            alert({ alertname: 'ServiceRestarting', resource_kind: 'service', resource_id: service, pod: `svc-${service}-a-b` }, { activeAt: '2026-11-30T13:00:00Z' }),
            alert({ alertname: 'JobRunOutOfMemory', resource_kind: 'job', resource_id: job, pod: `job-${job}-29934120-5whg5` }, { activeAt: '2026-11-30T15:00:00Z' }),
        ],
        project,
        names,
    );
    assert.deepEqual(
        alerts.map((a) => [a.name, a.resource.name, a.instance]),
        [
            ['JobRunOutOfMemory', null, '29934120-5whg5'],
            ['ServiceRestarting', 'api', 'a-b'],
        ],
    );
});
