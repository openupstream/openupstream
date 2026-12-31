import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { err, ok } from '../result.js';
import { fakeStorage } from '../testing/storage.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import {
    COVERAGE_QUERY,
    CPU_BURST_QUERY,
    CPU_QUERY,
    FUNCTION_CPU_QUERY,
    FUNCTION_REQUESTS_QUERY,
    HOUR_MS,
    JOB_CPU_BURST_QUERY,
    JOB_CPU_QUERY,
    JOB_MEMORY_QUERY,
    MEMORY_QUERY,
    cpuUnitOf,
    eventsForHour,
    hoursToMeter,
    jobRunsOf,
    meteringPass,
    shareOfHour,
} from './meter.js';
import { accountUsage, monthBounds } from './store.js';
import { insertDatabase } from '../testing/databases.js';

const GiB = 1024 ** 3;
const project = '11111111-1111-4111-8111-111111111111';
const account = '22222222-2222-4222-8222-222222222222';
const db = '33333333-3333-4333-8333-333333333333';
const svc = '44444444-4444-4444-8444-444444444444';
const job = '55555555-5555-4555-8555-555555555555';
const bucket = '66666666-6666-4666-8666-666666666666';
const fn = '88888888-8888-4888-8888-888888888888';
const hour = new Date('2026-11-15T10:00:00Z');
const ns = `project-${project}`;
const empty = { cpu: [], memory: [], jobRuns: [], egress: [], databases: [], buckets: [], accountOf: new Map([[project, account]]) };

test('the share of an hour a Resource existed', () => {
    const at = (minute: number) => new Date(hour.getTime() + minute * 60_000);
    assert.equal(shareOfHour(hour, new Date(0), undefined), 1);
    assert.equal(shareOfHour(hour, at(15), undefined), 0.75);
    assert.equal(shareOfHour(hour, at(15), at(45)), 0.5);
    assert.equal(shareOfHour(hour, at(70), undefined), 0, 'created after the hour');
    assert.equal(shareOfHour(hour, new Date(0), at(-5)), 0, 'deleted before it');
});

describe('eventsForHour', () => {
    test("the configured CPU: a Service's running pods' core-minutes, summed over its replicas (decision 195)", () => {
        const pod = (name: string, value: number) => ({ labels: { namespace: ns, pod: name }, value });
        const { events, unattributed } = eventsForHour(hour, {
            ...empty,
            // Two replicas of 250m all hour, and one of 500m for 12 minutes: 2 × 0.25 × 60 + 0.5 × 12 core-minutes.
            cpu: [pod(`svc-${svc}-5c8b-x1`, 15), pod(`svc-${svc}-5c8b-x2`, 15), pod(`svc-${svc}-7a1d-x3`, 6), pod('madauth-1', 9)],
        });
        assert.deepEqual(events.map((e) => [e.kind, e.resourceId, e.unit, e.quantity]), [['service', svc, 'cpu_hours_2x', 0.6]]);
        assert.equal(unattributed, 1, 'a pod of no Resource');
        assert.ok(events.every((e) => e.accountId === account && e.projectId === project));
    });

    test("each pod's CPU in the unit of its CPU burst, its limit over its request (decision 198); not known: 2×", () => {
        const pod = (name: string, value: number) => ({ labels: { namespace: ns, pod: name }, value });
        const { events } = eventsForHour(hour, {
            ...empty,
            // The Service moved from 1× to 4× in the hour: its old pod for 30 minutes, its new one for 30.
            cpu: [pod(`svc-${svc}-old-a`, 15), pod(`svc-${svc}-new-b`, 15), pod(`svc-${svc}-unknown-c`, 6)],
            cpuBurst: [pod(`svc-${svc}-old-a`, 1), pod(`svc-${svc}-new-b`, 4)],
            jobRuns: [{ namespace: ns, pod: `job-${job}-1-abcde`, start: hour, end: new Date(hour.getTime() + HOUR_MS), memoryBytes: 0, cpuCores: 0.5, cpuBurst: 1 }],
        });
        assert.deepEqual(
            events.map((e) => [e.kind, e.unit, e.quantity]),
            [
                ['service', 'cpu_hours_1x', 0.25],
                ['service', 'cpu_hours_4x', 0.25],
                ['service', 'cpu_hours_2x', 0.1],
                ['job', 'cpu_hours_1x', 0.5],
            ],
        );
    });

    test('the unit of a CPU burst is the nearest one; an unknown or broken ratio is the default 2×', () => {
        assert.deepEqual([1, 0.98, 2, 2.4, 4, 3.6, 9].map(cpuUnitOf), ['cpu_hours_1x', 'cpu_hours_1x', 'cpu_hours_2x', 'cpu_hours_2x', 'cpu_hours_4x', 'cpu_hours_4x', 'cpu_hours_4x']);
        assert.deepEqual([undefined, Number.NaN, Number.POSITIVE_INFINITY].map(cpuUnitOf), ['cpu_hours_2x', 'cpu_hours_2x', 'cpu_hours_2x']);
    });

    test("a Database has no CPU event: its CPU follows its memory and is in that price (decisions 151 and 195)", () => {
        const { events } = eventsForHour(hour, {
            ...empty,
            databases: [{ id: db, projectId: project, memoryMb: 1024, storageGb: 10, tier: 'production', createdAt: new Date(0), deletedAt: undefined }],
        });
        assert.deepEqual(events.map((e) => e.unit).sort(), ['postgres_memory_gb_hours', 'postgres_storage_gb_hours']);
    });

    test('a development server is billed in units of its own (decision 201)', () => {
        const { events } = eventsForHour(hour, {
            ...empty,
            databases: [{ id: db, projectId: project, memoryMb: 2048, storageGb: 5, tier: 'development', createdAt: new Date(0), deletedAt: undefined }],
        });
        assert.deepEqual(
            events.map((e) => [e.unit, e.quantity]).sort(),
            [
                ['postgres_dev_memory_gb_hours', 2],
                ['postgres_dev_storage_gb_hours', 5],
            ],
        );
    });

    test("a Service's and Job's memory from their running pods' byte-minutes; a Database's from its row, once, for its share of the hour", () => {
        const { events } = eventsForHour(hour, {
            ...empty,
            // Two replicas of 512 MiB running all hour: 2 × 512 MiB × 60 min.
            memory: [{ labels: { namespace: ns, pod: `svc-${svc}-a` }, value: 512 * 1024 ** 2 * 60 }, { labels: { namespace: ns, pod: `svc-${svc}-b` }, value: 512 * 1024 ** 2 * 60 }],
            databases: [{ id: db, projectId: project, memoryMb: 1024, storageGb: 10, tier: 'production', createdAt: new Date(hour.getTime() + 30 * 60_000), deletedAt: undefined }],
        });
        assert.deepEqual(
            events.map((e) => [e.kind, e.unit, e.quantity]),
            [
                ['service', 'memory_gb_hours', 1],
                ['postgres_server', 'postgres_memory_gb_hours', 0.5],
                ['postgres_server', 'postgres_storage_gb_hours', 5],
            ],
        );
    });

    test("egress per Resource from Traefik's rule services, a Bucket's storage from its bytes", () => {
        const domain = '77777777-7777-4777-8777-777777777777';
        const { events, unattributed } = eventsForHour(hour, {
            ...empty,
            egress: [
                // A Service's two rules (GET/HEAD and the rest), as Traefik names them: IngressRoute, then a hash of the rule.
                { labels: { service: `${ns}-domain-${domain}-svc-${svc}-51a488b8449908bf5258@kubernetescrd` }, value: 1.5 * GiB },
                { labels: { service: `${ns}-domain-${domain}-svc-${svc}-91f4d6391753b46679fc@kubernetescrd` }, value: GiB / 2 },
                { labels: { service: `${ns}-domain-${domain}-bucket-${bucket}-1d1774b9e054a90bd90c@kubernetescrd` }, value: GiB / 2 },
                { labels: { service: 'project-00000000-0000-4000-8000-000000000002-api-f3b293db17ee74e12407@kubernetescrd' }, value: GiB },
            ],
            buckets: [{ id: bucket, projectId: project, bytes: 3 * GiB, createdAt: new Date(0), deletedAt: undefined }],
        });
        assert.deepEqual(
            events.map((e) => [e.kind, e.resourceId, e.unit, e.quantity]),
            [
                ['service', svc, 'egress_gb', 2],
                ['bucket', bucket, 'egress_gb', 0.5],
                ['bucket', bucket, 'storage_gb_hours', 3],
            ],
        );
        assert.equal(unattributed, 1);
    });

    test("a Function's requests and CPU ms from the runner's counters, its egress from its fn IngressRoute (decision 218)", () => {
        const domain = '77777777-7777-4777-8777-777777777777';
        const deleted = '99999999-9999-4999-8999-999999999999';
        const other = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        const { events, unattributed } = eventsForHour(hour, {
            ...empty,
            egress: [{ labels: { service: `${ns}-domain-${domain}-fn-${fn}-2c0f9e1b7a6d5c4b3a29@kubernetescrd` }, value: GiB / 4 }],
            // increase() extrapolates, so counts need not be whole.
            functionRequests: [
                { labels: { function: fn, project: other }, value: 1200.4 },
                // A Function deleted since: its row is gone, the counters name its Project.
                { labels: { function: deleted, project }, value: 3 },
                // Neither a row nor a label: not billable.
                { labels: { function: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }, value: 5 },
                { labels: { function: fn }, value: 0 },
            ],
            functionCpuMs: [{ labels: { function: fn, project }, value: 48_000 }],
            projectOfFunction: new Map([[fn, project]]),
        });
        assert.deepEqual(
            events.map((e) => [e.projectId, e.kind, e.resourceId, e.unit, e.quantity]),
            [
                [project, 'function', fn, 'egress_gb', 0.25],
                [project, 'function', fn, 'function_requests', 1200.4],
                [project, 'function', deleted, 'function_requests', 3],
                [project, 'function', fn, 'function_cpu_ms', 48_000],
            ],
            "the row's Project wins over the label",
        );
        assert.equal(unattributed, 1);
        assert.equal(FUNCTION_REQUESTS_QUERY, 'sum by (function, project) (increase(oup_function_requests_total[1h]))');
        assert.equal(FUNCTION_CPU_QUERY, 'sum by (function, project) (increase(oup_function_cpu_ms_total[1h]))');
    });

    test("a Job's runs bill their memory and CPU for exactly the seconds they ran, also when they cross the hour", () => {
        const at = (minute: number, second = 0) => new Date(hour.getTime() + minute * 60_000 + second * 1000);
        const GiB256 = 256 * 1024 ** 2;
        const { events } = eventsForHour(hour, {
            ...empty,
            jobRuns: [
                // 120 runs of 3 s at 256 MiB: 360 s × 0.25 GB.
                ...Array.from({ length: 120 }, (_, i) => ({ namespace: ns, pod: `job-${job}-${i}-abcde`, start: at(Math.floor(i / 2), (i % 2) * 30), end: at(Math.floor(i / 2), (i % 2) * 30 + 3), memoryBytes: GiB256, cpuCores: 0.5 })),
                // A run from 30 s before the hour to 30 s into it: half counts here.
                { namespace: ns, pod: `job-${job}-x-fghij`, start: at(0, -30), end: at(0, 30), memoryBytes: GiB256, cpuCores: 0.5 },
            ],
        });
        const seconds = 360 + 30;
        assert.deepEqual(
            events.map((e) => [e.kind, e.unit, e.quantity]),
            [
                ['job', 'memory_gb_hours', Math.round((seconds / 3600) * 0.25 * 1e6) / 1e6],
                ['job', 'cpu_hours_2x', Math.round((seconds / 3600) * 0.5 * 1e6) / 1e6],
            ],
        );
    });

    test('nothing for zero, and nothing for a Project whose Account is unknown', () => {
        const { events, unattributed } = eventsForHour(hour, {
            ...empty,
            cpu: [{ labels: { namespace: ns, pod: `svc-${svc}-a` }, value: 0 }],
            accountOf: new Map(),
            databases: [{ id: db, projectId: project, memoryMb: 256, storageGb: 1, tier: 'production', createdAt: new Date(0), deletedAt: undefined }],
        });
        assert.deepEqual(events, []);
        assert.equal(unattributed, 2, "the Database's memory and storage");
    });
});

test("memory is billed from the pods' limits, CPU from their requests: each is the configured size (decisions 193 and 195)", () => {
    // A Service's memory request is to follow its measured use, its limit stays the configured memory.
    for (const query of [MEMORY_QUERY, JOB_MEMORY_QUERY]) {
        assert.match(query, /kube_pod_container_resource_limits\{[^}]*resource="memory"/);
        assert.doesNotMatch(query, /resource_requests/);
    }
    // A pod's CPU limit is its configured CPU times its burst, its request the configured CPU.
    for (const query of [CPU_QUERY, JOB_CPU_QUERY]) {
        assert.match(query, /kube_pod_container_resource_requests\{[^}]*resource="cpu"/);
        assert.doesNotMatch(query, /resource_limits/);
    }
    // Its burst is the one over the other (decision 198).
    for (const [query, pods] of [[CPU_BURST_QUERY, 'svc-'], [JOB_CPU_BURST_QUERY, 'job-']] as const) {
        assert.match(query, new RegExp(`resource_limits\\{[^}]*resource="cpu", pod=~"${pods}[^}]*\\}\\) / sum by \\(namespace, pod\\) \\(kube_pod_container_resource_requests`));
    }
});

test('the hours to meter: after the last one, complete and settled, at most a day per pass, never older than Prometheus keeps', () => {
    const now = new Date('2026-11-15T10:04:00Z');
    assert.deepEqual(hoursToMeter(undefined, now).map((h) => h.toISOString()), ['2026-11-15T08:00:00.000Z'], 'first run: the last settled hour; 09:00 ends at 10:00 and settles at 10:05');
    assert.deepEqual(hoursToMeter(new Date('2026-11-15T08:00:00Z'), now), []);
    assert.deepEqual(hoursToMeter(new Date('2026-11-15T08:00:00Z'), new Date('2026-11-15T10:06:00Z')).map((h) => h.toISOString()), ['2026-11-15T09:00:00.000Z']);
    assert.equal(hoursToMeter(new Date('2026-11-13T00:00:00Z'), now).length, 24);
    assert.equal(hoursToMeter(new Date('2026-10-01T00:00:00Z'), now)[0]?.toISOString(), '2026-11-01T11:00:00.000Z', 'from 14 days back');
});

test('Job runs from the start, completion, last-seen, memory and CPU answers; a run without completion ends when last seen', () => {
    const at = (labels: Record<string, string>, value: number) => ({ labels, value });
    const a = { namespace: ns, pod: `job-${job}-1-a` };
    const b = { namespace: ns, pod: `job-${job}-2-b` };
    const runs = jobRunsOf([at(a, 1000), at(b, 2000), at({ namespace: ns, pod: 'job-x' }, 5)], [at(a, 1003)], [at(a, 1100), at(b, 2050)], [at(a, 2 ** 28), at(b, 2 ** 28)], [at(a, 0.25)]);
    assert.deepEqual(
        runs.map((r) => [r.pod, r.start.getTime() / 1000, r.end.getTime() / 1000, r.cpuCores]),
        [
            [a.pod, 1000, 1003, 0.25],
            [b.pod, 2000, 2050, 0],
        ],
    );
});

test('months in UTC', () => {
    assert.deepEqual(monthBounds('2026-11'), { start: new Date('2026-11-01T00:00:00Z'), end: new Date('2026-12-01T00:00:00Z') });
    assert.deepEqual(monthBounds('2026-12')?.end, new Date('2027-01-01T00:00:00Z'));
    assert.equal(monthBounds('2026-13'), undefined);
    assert.equal(monthBounds('26-11'), undefined);
});

describe('meteringPass', () => {
    let tdb: TestDatabase;
    let projectId: string;
    let accountId: string;
    let databaseId: string;
    // Metering reads Services' pods from Prometheus, not their rows.
    const serviceId = svc;
    const storage = fakeStorage();
    before(async () => {
        tdb = await createTestDatabase();
        accountId = (await tdb.pool.query<{ id: string }>(`insert into accounts (name) values ('Acme') returning id`)).rows[0]?.id ?? '';
        projectId = (await tdb.pool.query<{ id: string }>(`insert into projects (account_id, name) values ($1, 'shop') returning id`, [accountId])).rows[0]?.id ?? '';
        databaseId = await insertDatabase(tdb.pool, { projectId, name: 'main', memoryMb: 512, storageGb: 4, createdAt: '2026-11-01' });
        const created = await storage.createBucket('shop-assets');
        assert.ok(created.ok);
        const garage = storage.buckets.get('shop-assets');
        if (garage !== undefined) garage.bytes = 2 * GiB;
        await tdb.pool.query(`insert into buckets (project_id, name, garage_bucket_id, access_key_id, created_at) values ($1, 'shop-assets', $2, $3, '2026-11-01')`, [
            projectId,
            created.value.bucketId,
            created.value.accessKeyId,
        ]);
    });
    after(async () => tdb.close());

    const prometheus = (down = false, noData = false) => async (query: string, time?: Date) => {
        if (down) return err('connect ECONNREFUSED');
        assert.equal(time?.getUTCMinutes(), 0, 'each hour queried at its end');
        if (noData) return ok([]);
        if (query === COVERAGE_QUERY) return ok([{ labels: {}, value: 42 }]);
        // One Service replica of 500m all hour: 30 core-minutes.
        return ok(query === CPU_QUERY ? [{ labels: { namespace: `project-${projectId}`, pod: `svc-${serviceId}-a` }, value: 30 }] : []);
    };

    test('meters each settled hour once, with every unit, and the billing service reads the month', async () => {
        const logs: Record<string, unknown>[] = [];
        await tdb.pool.query(`insert into metered_hours (hour) values ('2026-11-15T07:00:00Z')`);
        const now = () => new Date('2026-11-15T10:06:00Z');
        await meteringPass({ pool: tdb.pool, prometheus: prometheus(), storage, log: (e) => logs.push(e), now });
        await meteringPass({ pool: tdb.pool, prometheus: prometheus(), storage, log: (e) => logs.push(e), now });
        const hours = await tdb.pool.query<{ hour: Date }>('select hour from metered_hours order by hour');
        assert.deepEqual(hours.rows.map((r) => r.hour.toISOString()), ['2026-11-15T07:00:00.000Z', '2026-11-15T08:00:00.000Z', '2026-11-15T09:00:00.000Z']);
        const events = await tdb.pool.query<{ resource_kind: string; unit: string; quantity: string; interval_start: Date }>(
            `select resource_kind, unit, quantity, interval_start from usage_events where interval_start = '2026-11-15T08:00:00Z' order by resource_kind, unit`,
        );
        assert.deepEqual(
            events.rows.map((r) => [r.resource_kind, r.unit, Number(r.quantity)]),
            [
                ['bucket', 'storage_gb_hours', 2],
                ['postgres_server', 'postgres_memory_gb_hours', 0.5],
                ['postgres_server', 'postgres_storage_gb_hours', 4],
                ['service', 'cpu_hours_2x', 0.5],
            ],
        );
        const usage = await accountUsage(tdb.pool, accountId, '2026-11');
        assert.deepEqual([usage?.hours, usage?.meteredHours], [720, 3]);
        assert.deepEqual(
            usage?.usage.find((u) => u.resource.kind === 'postgres_server' && u.unit === 'postgres_storage_gb_hours'),
            { projectId, resource: { kind: 'postgres_server', id: databaseId }, unit: 'postgres_storage_gb_hours', quantity: 8 },
            'two hours of 4 GB',
        );
        assert.equal(logs.filter((e) => e['msg'] === 'metering: hour metered').length, 2, 'the second pass found nothing new');
    });

    test('Prometheus or Garage down: the hour waits, nothing is written', async () => {
        const logs: Record<string, unknown>[] = [];
        const now = () => new Date('2026-11-15T11:06:00Z');
        await meteringPass({ pool: tdb.pool, prometheus: prometheus(true), storage, log: (e) => logs.push(e), now });
        storage.down = true;
        await meteringPass({ pool: tdb.pool, prometheus: prometheus(), storage, log: (e) => logs.push(e), now });
        storage.down = false;
        const metered = await tdb.pool.query(`select 1 from metered_hours where hour = '2026-11-15T10:00:00Z'`);
        assert.equal(metered.rowCount, 0);
        assert.deepEqual(logs.map((e) => e['msg']), ['metering: hour not metered yet', 'metering: hour not metered yet']);
        await meteringPass({ pool: tdb.pool, prometheus: prometheus(), storage, log: (e) => logs.push(e), now });
        assert.equal((await tdb.pool.query(`select 1 from metered_hours where hour = '2026-11-15T10:00:00Z'`)).rowCount, 1);
    });

    test('a Bucket Garage cannot size counts as empty and holds nothing back', async () => {
        const logs: Record<string, unknown>[] = [];
        await tdb.pool.query(`insert into buckets (project_id, name, garage_bucket_id, access_key_id, created_at) values ($1, 'out-of-step', 'gone', 'GKx', '2026-11-01')`, [projectId]);
        await meteringPass({ pool: tdb.pool, prometheus: prometheus(), storage, log: (e) => logs.push(e), now: () => new Date('2026-11-15T12:06:00Z') });
        assert.equal((await tdb.pool.query(`select 1 from metered_hours where hour = '2026-11-15T11:00:00Z'`)).rowCount, 1);
        assert.ok(logs.some((e) => e['msg'] === 'metering: Buckets Garage cannot size, counted as empty'));
        await tdb.pool.query(`update buckets set deleted_at = '2026-11-15T11:30:00Z' where name = 'out-of-step'`);
    });

    test('an hour Prometheus has no samples for waits two hours, then is metered from the rows alone', async () => {
        const logs: Record<string, unknown>[] = [];
        await meteringPass({ pool: tdb.pool, prometheus: prometheus(false, true), storage, log: (e) => logs.push(e), now: () => new Date('2026-11-15T13:06:00Z') });
        assert.equal((await tdb.pool.query(`select 1 from metered_hours where hour = '2026-11-15T12:00:00Z'`)).rowCount, 0);
        await meteringPass({ pool: tdb.pool, prometheus: prometheus(false, true), storage, log: (e) => logs.push(e), now: () => new Date('2026-11-15T15:01:00Z') });
        assert.equal((await tdb.pool.query(`select 1 from metered_hours where hour = '2026-11-15T12:00:00Z'`)).rowCount, 1);
        assert.ok(logs.some((e) => e['msg'] === 'metering: no Prometheus data for the hour; only Databases, Buckets and Mail metered'));
        const cpu = await tdb.pool.query(`select 1 from usage_events where unit = 'cpu_hours_2x' and interval_start = '2026-11-15T12:00:00Z'`);
        assert.equal(cpu.rowCount, 0);
    });

    test('a deleted Database is billed for the part of the hour it lived', async () => {
        await tdb.pool.query(`update postgres_servers set deleted_at = '2026-11-15T15:15:00Z' where id = $1`, [databaseId]);
        await meteringPass({ pool: tdb.pool, prometheus: prometheus(), storage, log: () => undefined, now: () => new Date('2026-11-15T17:06:00Z') });
        const events = await tdb.pool.query<{ unit: string; quantity: string; interval_start: Date }>(
            `select unit, quantity, interval_start from usage_events where resource_id = $1 and unit = 'postgres_storage_gb_hours' and interval_start >= '2026-11-15T15:00:00Z' order by interval_start`,
            [databaseId],
        );
        assert.deepEqual(events.rows.map((r) => [r.interval_start.toISOString(), Number(r.quantity)]), [['2026-11-15T15:00:00.000Z', 1]]);
        assert.equal(HOUR_MS, 3_600_000);
    });

    test("a Function's requests and CPU ms go to its row's Project, a deleted one's to its counters' project label", async () => {
        const digest = `sha256:${'a'.repeat(64)}`;
        await tdb.pool.query(`insert into function_components (project_id, digest, bytes, size_bytes) values ($1, $2, '\\x00', 1)`, [projectId, digest]);
        const functionId = (
            await tdb.pool.query<{ id: string }>(`insert into functions (project_id, name, component_digest) values ($1, 'router', $2) returning id`, [projectId, digest])
        ).rows[0]?.id;
        const deleted = '99999999-9999-4999-8999-999999999999';
        const runner = async (query: string, time?: Date) =>
            query === FUNCTION_REQUESTS_QUERY
                ? ok([
                      { labels: { function: functionId ?? '' }, value: 10 },
                      { labels: { function: deleted, project: projectId }, value: 2 },
                  ])
                : query === FUNCTION_CPU_QUERY
                  ? ok([{ labels: { function: functionId ?? '' }, value: 340 }])
                  : prometheus()(query, time);
        await meteringPass({ pool: tdb.pool, prometheus: runner, storage, log: () => undefined, now: () => new Date('2026-11-15T18:06:00Z') });
        const events = await tdb.pool.query<{ project_id: string; resource_id: string; unit: string; quantity: string }>(
            `select project_id, resource_id, unit, quantity from usage_events where resource_kind = 'function' and interval_start = '2026-11-15T17:00:00Z' order by unit, quantity`,
        );
        assert.deepEqual(
            events.rows.map((r) => [r.project_id, r.resource_id, r.unit, Number(r.quantity)]),
            [
                [projectId, functionId, 'function_cpu_ms', 340],
                [projectId, deleted, 'function_requests', 2],
                [projectId, functionId, 'function_requests', 10],
            ],
        );
    });

    test("a Mail domain's recipients and bytes of the hour, also when the Project is gone by then", async () => {
        const mailDomain = '77777777-7777-4777-8777-777777777777';
        const gone = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        const message = (of: string, id: string, recipients: number, bytes: number, at: string) =>
            tdb.pool.query(
                `insert into mail_message_accounts (message_id, account_id, project_id, mail_domain_id, recipients, size_bytes, created_at) values (gen_random_uuid(), $1, $2, $3, $4, $5, $6)`,
                [accountId, of, id, recipients, bytes, at],
            );
        await message(projectId, mailDomain, 50, 10 * 1024 ** 2, '2026-11-15T18:00:00Z');
        await message(projectId, mailDomain, 3, 2048, '2026-11-15T18:59:59Z');
        await message(projectId, mailDomain, 9, 2048, '2026-11-15T19:00:00Z');
        await message(gone, gone, 2, 1024 ** 2, '2026-11-15T18:30:00Z');
        // Prometheus has nothing: the rows say it all.
        await meteringPass({ pool: tdb.pool, prometheus: prometheus(false, true), storage, log: () => undefined, now: () => new Date('2026-11-15T21:01:00Z') });
        const events = await tdb.pool.query<{ account_id: string; project_id: string; resource_id: string; unit: string; quantity: string }>(
            `select account_id, project_id, resource_id, unit, quantity from usage_events where resource_kind = 'mail_domain' and interval_start = '2026-11-15T18:00:00Z' order by resource_id, unit`,
        );
        assert.deepEqual(
            events.rows.map((r) => [r.account_id, r.project_id, r.resource_id, r.unit, Number(r.quantity)]),
            [
                [accountId, projectId, mailDomain, 'egress_gb', 0.488287],
                [accountId, projectId, mailDomain, 'mail_recipients', 53],
                [accountId, gone, gone, 'egress_gb', 0.001953],
                [accountId, gone, gone, 'mail_recipients', 2],
            ],
        );
    });
});
