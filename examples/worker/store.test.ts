/**
 * The queue against a real Postgres: `SKIP LOCKED` is the point of the
 * demo, and no fake shows it. Uses the server at TEST_DATABASE_URL (CI),
 * else starts one in Docker, and works in a database of its own.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RIGHTS, awaitRoles, migrate, parseRoles, postgresQueue } from './store.js';
import { type Task, type TaskQueue, digest } from './tasks.js';

let container: StartedPostgreSqlContainer | undefined;
let serverUrl = '';
let pool: pg.Pool;
const name = `examples_worker_test_${randomBytes(6).toString('hex')}`;
const closed: Promise<void>[] = [];

async function onServer(sql: string): Promise<void> {
    const client = new pg.Client({ connectionString: serverUrl });
    await client.connect();
    await client.query(sql);
    await client.end();
}

before(async () => {
    const configured = process.env['TEST_DATABASE_URL'];
    container = configured ? undefined : await new PostgreSqlContainer('postgres:17-alpine').start();
    serverUrl = configured ?? (container as StartedPostgreSqlContainer).getConnectionUri();
    await onServer(`create database ${name}`);
    const url = new URL(serverUrl);
    url.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: url.toString(), max: 10 });
    // Wait for every connection to close before the drop, which would otherwise end them with an error.
    pool.on('connect', (client) => closed.push(new Promise((resolve) => client.once('end', () => resolve()))));
});

after(async () => {
    await pool.end();
    await Promise.all(closed);
    await onServer(`drop database ${name} with (force)`);
    await container?.stop();
});

const reset = () => pool.query('truncate tasks');
const noWork = async (task: Task): Promise<string> => task.payload;

/** A promise and the function that resolves it. */
const latch = (): { readonly promise: Promise<void>; readonly open: () => void } => {
    let open = () => {};
    const promise = new Promise<void>((resolve) => {
        open = resolve;
    });
    return { promise, open };
};

test('the table is created by migrate alone, any number of times and at once', async () => {
    await assert.rejects(postgresQueue(pool, 'a').enqueue(1), /relation "tasks" does not exist/, 'the queue creates nothing');
    await Promise.all([migrate(pool), migrate(pool), migrate(pool)]);
    await migrate(pool);
});

test('each role may do what its part of the demo does, and nothing else', async () => {
    const suffix = randomBytes(4).toString('hex');
    const roles = { worker: `svc_worker_${suffix}`, enqueue: `job_enqueue_${suffix}`, cleanup: `job_cleanup_${suffix}` };
    assert.deepEqual(await awaitRoles(pool, Object.values(roles), { tries: 2, wait: async () => undefined }), Object.values(roles), 'none exists yet');
    for (const role of Object.values(roles)) {
        await pool.query(`create role ${role} nologin`);
    }
    // One that appears while it is waited for, as a role does a few seconds after its deploy.
    const late = `svc_late_${suffix}`;
    assert.deepEqual(await awaitRoles(pool, [roles.worker, late], { tries: 3, wait: () => pool.query(`create role ${late} nologin`).then(() => undefined) }), []);
    // A right the role got some other way, or from an earlier version of RIGHTS, does not stay.
    await pool.query(`grant truncate on tasks to ${roles.cleanup}`);
    await migrate(pool, roles);
    await migrate(pool, roles);
    await reset();
    // Each as its role, on one connection, in a transaction that is rolled back.
    const as = async (role: string, sql: string): Promise<string> => {
        const client = await pool.connect();
        await client.query('begin');
        await client.query(`set local role ${role}`);
        const outcome = await client.query(sql).then(
            () => 'allowed',
            (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );
        await client.query('rollback');
        client.release();
        return outcome;
    };
    const statements = {
        select: 'select id from tasks',
        insert: `insert into tasks (batch, payload) values (gen_random_uuid(), 'x')`,
        update: `update tasks set result = 'x'`,
        delete: 'delete from tasks',
        truncate: 'truncate tasks',
        'create table': 'create table other (id int)',
    };
    for (const [part, role] of Object.entries(roles) as [keyof typeof RIGHTS, string][]) {
        const allowed = Object.entries(statements).flatMap(([right, sql]) => [as(role, sql).then((outcome) => (outcome === 'allowed' ? [right] : []))]);
        assert.deepEqual((await Promise.all(allowed)).flat().join(', '), RIGHTS[part], `${part} as ${role}`);
    }
    // The worker's own statement, a lock on a row, needs both of its rights.
    assert.equal(await as(roles.worker, 'select id from tasks where done_at is null order by id limit 1 for update skip locked'), 'allowed');
    for (const role of [...Object.values(roles), late]) {
        await pool.query(`drop owned by ${role}`);
        await pool.query(`drop role ${role}`);
    }
});

test('the arguments say which role does what', () => {
    assert.deepEqual(parseRoles([]), { ok: true, value: {} });
    assert.deepEqual(parseRoles(['worker=svc_worker', 'cleanup=job_cleanup']), { ok: true, value: { worker: 'svc_worker', cleanup: 'job_cleanup' } });
    assert.equal(parseRoles(['web=svc_web']).ok, false, 'no part of the demo');
    assert.equal(parseRoles(['worker=svc-worker']).ok, false, 'no role name');
    assert.equal(parseRoles(['worker=a=b']).ok, false);
    assert.equal(parseRoles(['worker']).ok, false);
    assert.deepEqual(parseRoles(['worker=svc_a', 'worker=svc_b']), { ok: false, error: 'worker is named twice: one role per part' });
});

test('a task another worker holds is skipped, not waited for', async () => {
    const a = postgresQueue(pool, 'a');
    const b = postgresQueue(pool, 'b');
    await reset();
    const batch = await a.enqueue(2);
    const holding = latch();
    const taken = latch();
    const first = a.takeOne(async (task) => {
        taken.open();
        await holding.promise;
        return digest(task.payload);
    });
    await taken.promise;
    const seen: Task[] = [];
    assert.equal(await b.takeOne(async (task) => (seen.push(task), digest(task.payload))), true);
    assert.equal(seen[0]?.payload, 'task 2 of 2');
    assert.equal(await b.takeOne(noWork), false);
    holding.open();
    assert.equal(await first, true);
    assert.deepEqual(await a.progress(batch), { done: 2, open: 0, byWorker: { a: 1, b: 1 } });
    const { rows } = await pool.query<{ payload: string; result: string }>('select payload, result from tasks');
    assert.ok(rows.every((row) => row.result === digest(row.payload)));
});

test('workers in parallel do every task exactly once', async () => {
    const workers = ['a', 'b', 'c', 'd'].map((worker) => postgresQueue(pool, worker));
    const queue = postgresQueue(pool, 'enqueue');
    await reset();
    const batch = await queue.enqueue(40);
    const drain = async (worker: TaskQueue): Promise<number> => {
        let took = 0;
        while (await worker.takeOne(async (task) => (await new Promise((resolve) => setTimeout(resolve, 5)), digest(task.payload)))) {
            took += 1;
        }
        return took;
    };
    const took = await Promise.all(workers.map(drain));
    assert.equal(took.reduce((sum, n) => sum + n, 0), 40);
    const progress = await queue.progress(batch);
    assert.equal(progress.done, 40);
    assert.deepEqual(Object.values(progress.byWorker).reduce((sum, n) => sum + n, 0), 40);
});

test('a task whose work fails stays open for the next worker', async () => {
    const queue = postgresQueue(pool, 'a');
    await reset();
    const batch = await queue.enqueue(1);
    await assert.rejects(queue.takeOne(() => Promise.reject(new Error('worker crashed'))), /worker crashed/);
    assert.deepEqual(await queue.progress(batch), { done: 0, open: 1, byWorker: {} });
    assert.equal(await queue.takeOne(noWork), true);
    assert.deepEqual(await queue.progress(batch), { done: 1, open: 0, byWorker: { a: 1 } });
});

test('cleanup deletes only tasks done longer ago than its hours', async () => {
    const queue = postgresQueue(pool, 'a');
    await reset();
    await queue.enqueue(3);
    assert.equal(await queue.takeOne(noWork), true);
    assert.equal(await queue.takeOne(noWork), true);
    await pool.query("update tasks set done_at = now() - interval '25 hours' where id = (select min(id) from tasks)");
    assert.equal(await queue.deleteDone(24), 1);
    assert.equal(await queue.deleteDone(0), 1);
    const { rows } = await pool.query<{ open: number }>('select count(*)::int as open from tasks where done_at is null');
    assert.deepEqual(rows, [{ open: 1 }]);
});
