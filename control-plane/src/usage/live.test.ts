import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bucket, Job, Service } from '@openupstream/sdk';
import type { PodInfo } from '../kube.js';
import { err, ok } from '../result.js';
import { type ProjectRows, cpuQuery, databaseSizeQuery, diskQuery, functionQuery, measure, memoryQuery, usageOf, walQuery } from './live.js';

const PROJECT = '10000000-0000-4000-8000-000000000001';
const DB = '20000000-0000-4000-8000-000000000001';
const SVC = '30000000-0000-4000-8000-000000000001';
const JOB = '40000000-0000-4000-8000-000000000001';
const BUCKET = '50000000-0000-4000-8000-000000000001';
const NAMESPACE = `project-${PROJECT}`;

const database: ProjectRows['servers'][number] = { id: DB, name: 'main', memoryMb: 512, storageGb: 10, databases: [{ id: DB, name: 'main', postgresName: 'main' }] };
const service = { id: SVC, projectId: PROJECT, name: 'web', replicas: 2, memoryMb: 256, cpuMillicores: 250 } as Service;
const job = { id: JOB, projectId: PROJECT, name: 'report', memoryMb: 128, cpuMillicores: 100 } as Job;
const bucket = { id: BUCKET, projectId: PROJECT, name: 'assets' } as Bucket;
const rows = { servers: [database], services: [service], jobs: [job], buckets: [bucket] };

const pod = (name: string, phase: string, more: Partial<PodInfo> = {}): PodInfo => ({
    name,
    nodeName: 'node-a',
    containers: [{ name: 'main', restartCount: 0, state: phase === 'Running' ? 'running' : phase === 'Pending' ? 'waiting' : 'terminated' }],
    phase,
    startedAt: new Date('2026-11-15T10:00:00Z'),
    terminating: false,
    ...more,
});

const pods = [
    pod(`db-${DB}-2`, 'Running', { nodeName: 'node-b' }),
    pod(`db-${DB}-1`, 'Running'),
    pod(`db-${DB}-pooler-7fc97584bb-8ppj5`, 'Running'),
    pod(`svc-${SVC}-5d4f-abcde`, 'Running', { containers: [{ name: 'main', restartCount: 3, state: 'waiting' }] }),
    // Not scheduled yet: no node, no start time.
    { name: `svc-${SVC}-5d4f-fghij`, nodeName: undefined, containers: [{ name: 'main', restartCount: 0, state: 'waiting' as const }], phase: 'Pending', terminating: false },
    pod(`job-${JOB}-0a1b2c3d-xk2p9`, 'Succeeded'),
    pod(`job-${JOB}-9f8e7d6c-q1w2e`, 'Running', { terminating: true }),
    pod('svc-60000000-0000-4000-8000-000000000001-x-y', 'Running'),
    pod('something-else', 'Running'),
    // CloudNativePG's setup pod of instance 1.
    pod(`db-${DB}-1-initdb-x7k2p`, 'Succeeded'),
];
const sites = new Map<string, 'hetzner-fsn1' | 'ovh-lim' | null>([
    [`db-${DB}-1`, 'hetzner-fsn1'],
    [`db-${DB}-2`, 'ovh-lim'],
]);
const measurements = {
    cpuCores: new Map([
        [`db-${DB}-1`, 0.0344],
        [`db-${DB}-2`, 0.01],
        [`db-${DB}-pooler-7fc97584bb-8ppj5`, 0.0005],
        [`svc-${SVC}-5d4f-abcde`, 0.2],
        [`job-${JOB}-0a1b2c3d-xk2p9`, 0.5],
    ]),
    memoryBytes: new Map([
        [`db-${DB}-1`, 140_000_000],
        [`db-${DB}-2`, 130_000_000],
        [`db-${DB}-pooler-7fc97584bb-8ppj5`, 20_000_000],
        [`svc-${SVC}-5d4f-abcde`, 50_000_000],
    ]),
    diskBytes: new Map([
        [`db-${DB}-1`, 300_000_000],
        [`db-${DB}-2`, 310_000_000],
    ]),
    databaseBytes: new Map([
        [`db-${DB}-1`, new Map([['main', 120_000_000], ['postgres', 8_000_000]])],
        [`db-${DB}-2`, new Map([['main', 121_000_000]])],
        // A PgBouncer exports no database sizes; one would not count.
        [`db-${DB}-pooler-7fc97584bb-8ppj5`, new Map([['main', 999_000_000]])],
    ]),
    walBytes: new Map([
        [`db-${DB}-1`, 160_000_000],
        [`db-${DB}-2`, 176_000_000],
    ]),
};

test('each Resource with its instances, summed; a Database\'s disk is its fullest instance', () => {
    const [db, svc, run, assets] = usageOf(rows, pods, sites, measurements, new Map([[BUCKET, 4096]]));
    assert.deepEqual(
        db?.instances.map((instance) => [instance.name, instance.role, instance.site, instance.state, instance.cpuMillicores, instance.storageBytes]),
        [
            ['1', 'database', 'hetzner-fsn1', 'running', 34, 300_000_000],
            ['2', 'database', 'ovh-lim', 'running', 10, 310_000_000],
            ['pooler-7fc97584bb-8ppj5', 'pooler', null, 'running', 1, null],
        ],
    );
    assert.deepEqual(db?.cpuMillicores, { used: 45, allocated: null });
    // Without the PgBouncer's 20 MB: only the instances have the Database's size.
    assert.deepEqual(db?.memoryBytes, { used: 270_000_000, allocated: 2 * 512 * 2 ** 20 });
    assert.deepEqual(db?.storageBytes, { used: 310_000_000, allocated: 10 * 2 ** 30 });
    // Each Database's own size, on its fullest Postgres instance.
    assert.deepEqual(db?.databases, [{ id: DB, name: 'main', storageBytes: 121_000_000 }]);
    // Its WAL, on its fullest instance (decision 207).
    assert.equal(db?.walBytes, 176_000_000);
    assert.equal(svc?.databases, undefined);
    assert.equal(svc?.walBytes, undefined);

    assert.deepEqual(
        svc?.instances.map((instance) => [instance.name, instance.state, instance.restarts, instance.startedAt, instance.memoryBytes]),
        [
            ['5d4f-abcde', 'restarting', 3, '2026-11-15T10:00:00.000Z', 50_000_000],
            ['5d4f-fghij', 'starting', 0, null, null],
        ],
    );
    assert.deepEqual(svc?.cpuMillicores, { used: 200, allocated: 500 });
    assert.deepEqual(svc?.memoryBytes, { used: 50_000_000, allocated: 2 * 256 * 2 ** 20 });
    assert.deepEqual(svc?.storageBytes, { used: null, allocated: null });

    // A run that ended is listed, and neither its use nor its size counts any more.
    assert.deepEqual(run?.instances.map((instance) => [instance.name, instance.role, instance.state]), [
        ['0a1b2c3d-xk2p9', 'run', 'succeeded'],
        ['9f8e7d6c-q1w2e', 'run', 'stopping'],
    ]);
    assert.deepEqual(run?.cpuMillicores, { used: null, allocated: 100 });
    assert.deepEqual(run?.memoryBytes, { used: null, allocated: 128 * 2 ** 20 });

    assert.deepEqual(assets, {
        kind: 'bucket',
        id: BUCKET,
        name: 'assets',
        cpuMillicores: { used: null, allocated: null },
        memoryBytes: { used: null, allocated: null },
        storageBytes: { used: 4096, allocated: null },
        instances: [],
    });
});

test('without measurements the instances are listed and nothing is used; a Database without pods still has its sizes', () => {
    const [db, svc, , assets] = usageOf(rows, pods.slice(0, 2), sites, undefined, new Map());
    assert.deepEqual(db?.instances.map((instance) => [instance.name, instance.cpuMillicores, instance.memoryBytes, instance.storageBytes]), [
        ['1', null, null, null],
        ['2', null, null, null],
    ]);
    assert.deepEqual(db?.storageBytes, { used: null, allocated: 10 * 2 ** 30 });
    assert.deepEqual(db?.databases, [{ id: DB, name: 'main', storageBytes: null }]);
    assert.equal(db?.walBytes, null);
    assert.deepEqual(svc?.instances, []);
    assert.deepEqual(svc?.memoryBytes, { used: null, allocated: 2 * 256 * 2 ** 20 });
    assert.equal(assets?.storageBytes.used, null);
    const [alone] = usageOf({ ...rows, services: [], jobs: [], buckets: [] }, [], new Map(), undefined, new Map());
    assert.deepEqual(alone?.memoryBytes, { used: null, allocated: 512 * 2 ** 20 });
});

test("each Database of a server is found by its database's name in Postgres, `app` before decision 189", () => {
    const added = '60000000-0000-4000-8000-000000000001';
    const server = { ...database, databases: [{ id: DB, name: 'main', postgresName: null }, { id: added, name: 'auth', postgresName: 'auth' }] };
    const sizes = { ...measurements, databaseBytes: new Map([[`db-${DB}-1`, new Map([['app', 5000], ['main', 1], ['auth', 7000]])]]) };
    const [usage] = usageOf({ servers: [server], services: [], jobs: [], buckets: [] }, [pod(`db-${DB}-1`, 'Running')], new Map(), sizes, new Map());
    assert.deepEqual(usage?.databases, [
        { id: DB, name: 'main', storageBytes: 5000 },
        { id: added, name: 'auth', storageBytes: 7000 },
    ]);
});

test('each Postgres database\'s size is read per pod', async () => {
    const answer = await measure(
        async (query) =>
            ok(
                query === databaseSizeQuery(NAMESPACE)
                    ? [
                          { labels: { pod: `db-${DB}-1`, datname: 'main' }, value: 10 },
                          { labels: { pod: `db-${DB}-1`, datname: 'auth' }, value: 20 },
                          { labels: { pod: `db-${DB}-2`, datname: 'main' }, value: 11 },
                          { labels: { pod: `db-${DB}-2` }, value: 99 },
                      ]
                    : [],
            ),
        PROJECT,
        'dedicated',
    );
    assert.ok(answer.ok);
    assert.deepEqual(
        [...answer.value.databaseBytes].map(([pod, sizes]) => [pod, [...sizes]]),
        [
            [`db-${DB}-1`, [['main', 10], ['auth', 20]]],
            [`db-${DB}-2`, [['main', 11]]],
        ],
    );
    assert.equal(databaseSizeQuery(NAMESPACE), `max by (pod, datname) (cnpg_pg_database_size_bytes{namespace="${NAMESPACE}"})`);
});

test('the queries are asked for the Project\'s namespace; a volume\'s figure is found by its claim, Postgres\'s by its pod', async () => {
    const asked: string[] = [];
    const prometheus = (label: string) => async (query: string) => {
        asked.push(query);
        return ok([
            { labels: { [query.includes('volume_stats') || query.includes('cnpg') ? label : 'pod']: `db-${DB}-1` }, value: 7 },
            { labels: {}, value: 1 },
        ]);
    };
    const dedicated = await measure(prometheus('persistentvolumeclaim'), PROJECT, 'dedicated');
    assert.ok(dedicated.ok);
    assert.deepEqual(asked, [
        cpuQuery(NAMESPACE),
        memoryQuery(NAMESPACE),
        diskQuery(NAMESPACE, 'dedicated'),
        databaseSizeQuery(NAMESPACE),
        walQuery(NAMESPACE),
        functionQuery('requests', PROJECT),
        functionQuery('cpu_ms', PROJECT),
    ]);
    assert.equal(walQuery(NAMESPACE), `max by (pod) (cnpg_collector_pg_wal{namespace="${NAMESPACE}", value="size"})`);
    assert.deepEqual([...dedicated.value.diskBytes], [[`db-${DB}-1`, 7]]);
    assert.deepEqual([...dedicated.value.cpuCores], [[`db-${DB}-1`, 7]]);
    assert.match(diskQuery(NAMESPACE, 'dedicated'), /^max by \(persistentvolumeclaim\) \(kubelet_volume_stats_used_bytes\{namespace="project-1/);
    const shared = await measure(prometheus('pod'), PROJECT, 'shared');
    assert.ok(shared.ok);
    assert.deepEqual([...shared.value.diskBytes], [[`db-${DB}-1`, 7]]);
    assert.match(diskQuery(NAMESPACE, 'shared'), /cnpg_pg_database_size_bytes.*cnpg_collector_pg_wal\{namespace="project-1[^}]*value="size"\}/);
});

test('Prometheus not answering one query is an error', async () => {
    const down = await measure(async (query) => (query === memoryQuery(NAMESPACE) ? err('connect ECONNREFUSED') : ok([])), PROJECT, 'dedicated');
    assert.deepEqual(down, err('connect ECONNREFUSED'));
});

test("an added Database's Poolers are instances of its server (decision 189)", () => {
    const added = '60000000-0000-4000-8000-000000000001';
    const server = { ...database, databases: [{ id: DB, name: 'main', postgresName: 'main' }, { id: added, name: 'auth', postgresName: 'auth' }] };
    const pod = (name: string) => ({ name, nodeName: 'n1', containers: [{ restartCount: 0 }], ready: true }) as unknown as PodInfo;
    const [usage] = usageOf({ servers: [server], services: [], jobs: [], buckets: [] }, [pod(`db-${DB}-1`), pod(`db-${added}-pooler-7d9f-abcde`)], new Map(), undefined, new Map());
    assert.deepEqual(usage?.instances.map((instance) => [instance.name, instance.role]), [
        ['1', 'database'],
        ['pooler-7d9f-abcde', 'pooler'],
    ]);
});

test("a Function is listed with what it used over the last hour; one without a series used nothing", () => {
    const fn = '70000000-0000-4000-8000-000000000001';
    const idle = '70000000-0000-4000-8000-000000000002';
    const functions = [
        { id: fn, name: 'router' },
        { id: idle, name: 'idle' },
    ];
    const measured = { ...measurements, functionRequests: new Map([[fn, 41.6]]), functionCpuMs: new Map([[fn, 230]]) };
    const usage = usageOf({ servers: [], services: [], jobs: [], buckets: [], functions }, [], new Map(), measured, new Map());
    assert.deepEqual(
        usage.map((resource) => [resource.kind, resource.name, resource.lastHour, resource.instances.length]),
        [
            ['function', 'router', { requests: 42, cpuMs: 230 }, 0],
            ['function', 'idle', { requests: 0, cpuMs: 0 }, 0],
        ],
    );
    const unmeasured = usageOf({ servers: [], services: [], jobs: [], buckets: [], functions }, [], new Map(), undefined, new Map());
    assert.equal(unmeasured[0]?.lastHour, null);
});
