import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { PodResizeKube, ServicePodMemory } from '../kube.js';
import { err, ok } from '../result.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { PEAK_QUERY, marginFor, peaksByService, requestFor, sizingPass } from './sizing.js';
import { createService, listServiceRows, updateService } from './store.js';

const MiB = 2 ** 20;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test('the margin narrows as the history grows; nothing is lowered in the first hour (decision 193)', () => {
    assert.deepEqual([0, HOUR - 1, HOUR, DAY, 7 * DAY, 30 * DAY].map(marginFor), [undefined, undefined, 2, 1.5, 1.25, 1.25]);
});

test("a Service's request: its peak times the margin, at least 64 MiB, the limit when that is not less", () => {
    const at = (peakMb: number | undefined, historyMs: number, currentMb: number | null = null, limitMb = 1024) =>
        requestFor({ limitMb, peakBytes: peakMb === undefined ? undefined : peakMb * MiB, historyMs, currentMb });
    assert.equal(at(100, HOUR / 2), null, 'too young: the limit');
    assert.equal(at(100, 2 * HOUR), 200);
    assert.equal(at(100, 2 * DAY), 150);
    assert.equal(at(100, 8 * DAY), 125);
    assert.equal(at(10, 8 * DAY), 64, 'the floor');
    assert.equal(at(900, 2 * HOUR), null, 'twice the peak is above the limit');
    assert.equal(at(470, 2 * HOUR), null, '940 is less than 10% below the limit: it stays at the limit');
    assert.equal(at(undefined, 8 * DAY, 300), 300, 'nothing measured: what it has stays');
    assert.equal(at(undefined, 8 * DAY), null);
});

test('a change below 10% is not made, unless use went above the request', () => {
    const at = (peakMb: number, currentMb: number) => requestFor({ limitMb: 1024, peakBytes: peakMb * MiB, historyMs: 8 * DAY, currentMb });
    assert.equal(at(230, 300), 300, '288 is within 10% of 300');
    assert.equal(at(200, 300), 250, 'a larger drop is made');
    assert.equal(at(250, 300), 300, '313 is within 10%, and use is below the request: kept');
    assert.equal(at(310, 300), 388, 'use above the request: raised at once');
});

test("peaks per Service over all its pods; other pods are left out", () => {
    const id = randomUUID();
    const peaks = peaksByService([
        { labels: { pod: `svc-${id}-5c8b-a` }, value: 100 },
        { labels: { pod: `svc-${id}-7d1e-b` }, value: 300 },
        { labels: { pod: 'madauth-1' }, value: 900 },
    ]);
    assert.deepEqual([...peaks], [[id, 300]]);
});

let db: TestDatabase;
before(async () => {
    db = await createTestDatabase();
});
after(async () => db.close());

const digest = `sha256:${'0'.repeat(64)}`;
async function service(memoryMb = 1024) {
    const account = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('Acme') returning id`);
    const project = await db.pool.query<{ id: string }>(`insert into projects (account_id, name) values ($1, $2) returning id`, [account.rows[0]?.id, `p-${randomBytes(4).toString('hex')}`]);
    const projectId = project.rows[0]?.id as string;
    const created = await createService(db.pool, projectId, {
        id: randomUUID(),
        name: 'api',
        image: 'ghcr.io/acme/api:v1',
        imageDigest: digest,
        replicas: 2,
        memoryMb,
        cpuMillicores: 250,
        cpuBurst: 2 as const,
        rollout: 'overlap' as const,
        port: 8080,
        homeSite: null,
        registryAuth: null,
    });
    assert.ok(created.ok);
    return { projectId, id: created.value.id };
}

/** A fake cluster: the Service's pods and their requests, which a resize changes. */
function cluster(pods: Map<string, ServicePodMemory>, defer = false, only?: string) {
    const resized: { pod: string; mb: number }[] = [];
    const kube: PodResizeKube = {
        // Other tests' Services share the database; with `only`, they have no pods here.
        servicePodMemory: async (_namespace, serviceId) => ok(only === undefined || serviceId === only ? [...pods.values()] : []),
        resizePodMemory: async (_namespace, pod, container, requestMb) => {
            assert.equal(container, 'app');
            resized.push({ pod, mb: requestMb });
            const before = pods.get(pod)?.requestBytes ?? 0;
            pods.set(pod, { name: pod, requestBytes: requestMb * MiB, resizeBlocked: defer && requestMb * MiB > before });
            return ok(undefined);
        },
    };
    return { kube, resized };
}

const logs: Record<string, unknown>[] = [];
const log = (entry: Record<string, unknown>) => logs.push(entry);

test('the pass lowers a Service after an hour and resizes its running pods in place; the template takes it over at the next deploy', async () => {
    const { projectId, id } = await service();
    await db.pool.query(`update services set memory_sized_since = now() - interval '2 hours' where id = $1`, [id]);
    const pods = new Map([
        ['svc-a', { name: 'svc-a', requestBytes: 1024 * MiB, resizeBlocked: false }],
        ['svc-b', { name: 'svc-b', requestBytes: 1024 * MiB, resizeBlocked: false }],
    ]);
    const { kube, resized } = cluster(pods);
    const prometheus = async (query: string) => {
        assert.equal(query, PEAK_QUERY);
        return ok([
            { labels: { pod: `svc-${id}-5c8b-a` }, value: 150 * MiB },
            { labels: { pod: `svc-${id}-5c8b-b` }, value: 90 * MiB },
        ]);
    };
    await sizingPass({ pool: db.pool, prometheus, kube, log });
    const { rows } = await db.pool.query<{ memory_request_mb: number | null; template_memory_request_mb: number | null }>(
        'select memory_request_mb, template_memory_request_mb from services where id = $1',
        [id],
    );
    assert.deepEqual(rows[0], { memory_request_mb: 300, template_memory_request_mb: null }, 'twice the peak; the template is not changed');
    assert.deepEqual(resized, [
        { pod: 'svc-a', mb: 300 },
        { pod: 'svc-b', mb: 300 },
    ]);
    const row = () => listServiceRows(db.pool, 'hetzner-fsn1', projectId).then((all) => all.find((r) => r.service.id === id));
    assert.equal((await row())?.memoryRequestMb, undefined, 'the operator keeps the template as it is');

    // A second pass with the same peak changes nothing.
    await sizingPass({ pool: db.pool, prometheus, kube, log });
    assert.equal(resized.length, 2);

    // A deploy rolls the Service anyway: its template takes the request over.
    assert.ok((await updateService(db.pool, projectId, id, { replicas: 3 })).ok);
    assert.equal((await row())?.memoryRequestMb, 300);

    // The same memory size sent again is an ordinary deploy: the history goes on.
    assert.ok((await updateService(db.pool, projectId, id, { memoryMb: 1024, replicas: 2 })).ok);
    assert.equal((await row())?.memoryRequestMb, 300);

    // A new memory size starts the history again, at the limit.
    assert.ok((await updateService(db.pool, projectId, id, { memoryMb: 2048 })).ok);
    const reset = await db.pool.query<{ memory_request_mb: number | null; template_memory_request_mb: number | null; fresh: boolean }>(
        `select memory_request_mb, template_memory_request_mb, memory_sized_since > now() - interval '1 minute' as fresh from services where id = $1`,
        [id],
    );
    assert.deepEqual(reset.rows[0], { memory_request_mb: null, template_memory_request_mb: null, fresh: true });
    await sizingPass({ pool: db.pool, prometheus, kube, log });
    assert.deepEqual(resized.slice(2), [
        { pod: 'svc-a', mb: 2048 },
        { pod: 'svc-b', mb: 2048 },
    ], 'its pods back at the limit until it has an hour of history');
});

test('a raise its node has no room for is written to the template, which rolls the Service elsewhere (decision 204)', async () => {
    const { projectId, id } = await service();
    // Lowered to 100 MiB a day ago, and its template took that over at a deploy.
    await db.pool.query(
        `update services set memory_sized_since = now() - interval '2 hours', memory_request_mb = 100, template_memory_request_mb = 100 where id = $1`,
        [id],
    );
    const pods = new Map([['svc-d', { name: 'svc-d', requestBytes: 100 * MiB, resizeBlocked: false }]]);
    const { kube, resized } = cluster(pods, true, id);
    const prometheus = async () => ok([{ labels: { pod: `svc-${id}-5c8b-d` }, value: 900 * MiB }]);
    const row = () => listServiceRows(db.pool, 'hetzner-fsn1', projectId).then((all) => all.find((r) => r.service.id === id));

    // The first pass raises the request to the limit and resizes in place; the kubelet defers it.
    await sizingPass({ pool: db.pool, prometheus, kube, log });
    assert.deepEqual(resized, [{ pod: 'svc-d', mb: 1024 }]);
    assert.equal((await row())?.memoryRequestMb, 100, 'the template waits for the kubelet once');

    // The next pass sees the resize still deferred: the template takes the request, a rolling deploy.
    await sizingPass({ pool: db.pool, prometheus, kube, log });
    assert.equal((await row())?.memoryRequestMb, undefined, 'at the limit');
    assert.ok(logs.some((entry) => entry['msg'] === 'memory sizing: raise does not fit in place, rolling' && entry['service'] === id));
    assert.equal(resized.length, 1, 'no second resize of the pod');
});

test('a deferred raise rolls also a Service whose template is still at its limit', async () => {
    const { projectId, id } = await service();
    // Lowered in place to 100 MiB, never deployed since: the template requests the limit.
    await db.pool.query(`update services set memory_sized_since = now() - interval '2 hours', memory_request_mb = 100 where id = $1`, [id]);
    const { kube } = cluster(new Map([['svc-f', { name: 'svc-f', requestBytes: 100 * MiB, resizeBlocked: false }]]), true, id);
    const prometheus = async () => ok([{ labels: { pod: `svc-${id}-5c8b-f` }, value: 300 * MiB }]);
    await sizingPass({ pool: db.pool, prometheus, kube, log });
    await sizingPass({ pool: db.pool, prometheus, kube, log });
    const rows = await listServiceRows(db.pool, 'hetzner-fsn1', projectId);
    assert.equal(rows.find((r) => r.service.id === id)?.memoryRequestMb, 600, 'the template takes the raised request');
});

test('a resize the kubelet applies does not roll the Service', async () => {
    const { projectId, id } = await service();
    await db.pool.query(
        `update services set memory_sized_since = now() - interval '2 hours', memory_request_mb = 100, template_memory_request_mb = 100 where id = $1`,
        [id],
    );
    const { kube } = cluster(new Map([['svc-e', { name: 'svc-e', requestBytes: 100 * MiB, resizeBlocked: false }]]), false, id);
    const prometheus = async () => ok([{ labels: { pod: `svc-${id}-5c8b-e` }, value: 300 * MiB }]);
    await sizingPass({ pool: db.pool, prometheus, kube, log });
    await sizingPass({ pool: db.pool, prometheus, kube, log });
    const rows = await listServiceRows(db.pool, 'hetzner-fsn1', projectId);
    assert.equal(rows.find((r) => r.service.id === id)?.memoryRequestMb, 100, 'raised to 600 in place; the template keeps 100 until a deploy');
});

test('without Prometheus nothing is changed', async () => {
    const { id } = await service();
    await db.pool.query(`update services set memory_sized_since = now() - interval '2 days', memory_request_mb = 400 where id = $1`, [id]);
    const { kube, resized } = cluster(new Map([['svc-c', { name: 'svc-c', requestBytes: 400 * MiB, resizeBlocked: false }]]));
    await sizingPass({ pool: db.pool, prometheus: async () => err('connection refused'), kube, log });
    const { rows } = await db.pool.query<{ memory_request_mb: number }>('select memory_request_mb from services where id = $1', [id]);
    assert.equal(rows[0]?.memory_request_mb, 400);
    assert.deepEqual(resized, []);
    assert.ok(logs.some((entry) => entry['msg'] === 'memory sizing: Prometheus did not answer'));
});
