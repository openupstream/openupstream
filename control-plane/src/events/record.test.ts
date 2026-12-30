import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ResourcePod } from '../kube.js';
import { ok } from '../result.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { eventsOf, eventsPass } from './record.js';
import { listEvents, eventSummary } from './store.js';

const projectId = '8b941c47-018a-4de6-92b6-95d8b6a85022';
const service = '23c8c43b-9eed-4b43-acc1-5174ee058c46';
const job = 'e44a2fcd-9fee-4f0c-a1f7-0ba5a75ca0c6';
// Yesterday: with a fixed date the retention deletes the events once it is 30 days ago.
const day = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
const at = (time: string) => new Date(`${day}T${time}Z`);

const pod = (name: string, overrides: Partial<ResourcePod> = {}): ResourcePod => ({
    namespace: `project-${projectId}`,
    name,
    uid: '11111111-1111-4111-8111-111111111111',
    projectId,
    terminating: false,
    reason: undefined,
    message: undefined,
    endedAt: at('14:00:00'),
    containers: [],
    ...overrides,
});

const stop = (reason: string, exitCode: number, finished: string) => ({ reason, exitCode, message: undefined, finishedAt: at(finished) });

describe('eventsOf: what the pods show happened', () => {
    test("a Service's last stop for memory, a run that failed, an eviction; a run that succeeded is none", () => {
        const rows = eventsOf([
            pod(`svc-${service}-6856855659-swlxn`, { containers: [{ name: 'app', terminated: undefined, lastTerminated: stop('OOMKilled', 128, '14:05:00') }] }),
            pod(`job-${job}-29934120-5whg5`, { uid: '22222222-2222-4222-8222-222222222222', containers: [{ name: 'app', terminated: stop('Error', 1, '14:06:00'), lastTerminated: undefined }] }),
            pod(`job-${job}-29934180-aaaaa`, { uid: '33333333-3333-4333-8333-333333333333', containers: [{ name: 'app', terminated: stop('Completed', 0, '14:07:00'), lastTerminated: undefined }] }),
            pod(`svc-${service}-6856855659-evict`, { uid: '44444444-4444-4444-8444-444444444444', reason: 'Evicted', message: 'Pod ephemeral local storage usage exceeds the total limit of containers 2Gi.', endedAt: at('14:08:00') }),
        ]);
        assert.deepEqual(
            rows.map((row) => [row.resourceKind, row.instance, row.kind, row.exitCode, row.container]),
            [
                ['service', '6856855659-swlxn', 'out_of_memory', 128, 'app'],
                ['job', '29934120-5whg5', 'crashed', 1, 'app'],
                ['service', '6856855659-evict', 'evicted', null, ''],
            ],
        );
    });

    test("a Service exiting with 0 is a stop; a pod being deleted, a Database's and another namespace's are left out", () => {
        const exited = [{ name: 'app', terminated: undefined, lastTerminated: stop('Completed', 0, '14:05:00') }];
        assert.deepEqual(eventsOf([pod(`svc-${service}-a-b`, { containers: exited })]).map((row) => row.kind), ['exited']);
        const crashed = [{ name: 'app', terminated: stop('Error', 143, '14:05:00'), lastTerminated: undefined }];
        assert.deepEqual(eventsOf([pod(`svc-${service}-a-b`, { terminating: true, containers: crashed })]), []);
        assert.deepEqual(eventsOf([pod(`db-${service}-1`, { containers: crashed })]), []);
        assert.deepEqual(eventsOf([pod(`svc-${service}-a-b`, { namespace: 'project-other', containers: crashed })]), []);
    });

    test("a container lost with its node or sandbox is the platform's, not an event", () => {
        const lost = (reason: string, exitCode: number) => [{ name: 'app', terminated: undefined, lastTerminated: stop(reason, exitCode, '14:05:00') }];
        assert.deepEqual(eventsOf([pod(`svc-${service}-a-b`, { containers: lost('Unknown', 255) })]), []);
        assert.deepEqual(eventsOf([pod(`job-${job}-29934120-5whg5`, { containers: lost('ContainerStatusUnknown', 137) })]), []);
    });

    test('the same stop as last and current state is one event', () => {
        const same = stop('OOMKilled', 128, '14:05:00');
        assert.equal(eventsOf([pod(`svc-${service}-a-b`, { containers: [{ name: 'app', terminated: same, lastTerminated: same }] })]).length, 1);
    });

    test('in words', () => {
        assert.equal(eventSummary({ kind: 'out_of_memory', resourceKind: 'service', exitCode: 128 }), 'The replica ran out of memory and was stopped, then restarted.');
        assert.equal(eventSummary({ kind: 'crashed', resourceKind: 'job', exitCode: 1 }), 'The run failed: its process exited with code 1.');
    });
});

describe('eventsPass', () => {
    let db: TestDatabase;
    let project: string;
    before(async () => {
        db = await createTestDatabase();
        const account = (await db.pool.query<{ id: string }>(`insert into accounts (name) values ('Acme') returning id`)).rows[0]?.id ?? '';
        project = (await db.pool.query<{ id: string }>(`insert into projects (account_id, name) values ($1, 'shop') returning id`, [account])).rows[0]?.id ?? '';
    });
    after(async () => db.close());

    test('records each stop once, keeps it after the pod is gone, forgets it after 30 days', async () => {
        const pods = [
            {
                ...pod(`svc-${service}-6856855659-swlxn`, { containers: [{ name: 'app', terminated: undefined, lastTerminated: stop('OOMKilled', 128, '14:05:00') }] }),
                namespace: `project-${project}`,
                projectId: project,
            },
        ];
        const logs: Record<string, unknown>[] = [];
        const deps = { pool: db.pool, listResourcePods: async () => ok(pods), log: (entry: Record<string, unknown>) => logs.push(entry) };
        await eventsPass(deps);
        await eventsPass(deps);
        const events = await listEvents(db.pool, project, 100);
        assert.deepEqual(
            events.map((event) => [event.resourceKind, event.resourceId, event.kind, event.happenedAt.toISOString()]),
            [['service', service, 'out_of_memory', at('14:05:00').toISOString()]],
        );
        assert.equal(logs.filter((entry) => entry['msg'] === 'events: recorded').length, 1);
        await eventsPass({ ...deps, listResourcePods: async () => ok([]) });
        assert.equal((await listEvents(db.pool, project, 100)).length, 1);
        await db.pool.query(`update resource_events set happened_at = now() - interval '31 days'`);
        await eventsPass({ ...deps, listResourcePods: async () => ok([]) });
        assert.equal((await listEvents(db.pool, project, 100)).length, 0);
    });

    test('pods of a Project without a row (deleted, its namespace still going) are left out', async () => {
        const stray = { ...pod(`svc-${service}-x-y`, { uid: '55555555-5555-4555-8555-555555555555', containers: [{ name: 'app', terminated: undefined, lastTerminated: stop('Error', 1, '15:00:00') }] }), namespace: 'project-99999999-9999-4999-8999-999999999999', projectId: '99999999-9999-4999-8999-999999999999' };
        await eventsPass({ pool: db.pool, listResourcePods: async () => ok([stray]), log: () => undefined });
        assert.equal((await db.pool.query('select count(*)::int as n from resource_events')).rows[0]?.n, 0);
    });
});
