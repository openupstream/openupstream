import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { lockPool, runExclusively } from './exclusive.js';
import { type TestDatabase, createTestDatabase } from './testing/postgres.js';

let db: TestDatabase;

before(async () => {
    db = await createTestDatabase();
});

after(async () => {
    await db.close();
});

const quiet = () => undefined;

test('loops holding their locks at once leave the shared pool to their passes, however few connections it has', async () => {
    const shared = new pg.Pool({ connectionString: db.url, max: 2, connectionTimeoutMillis: 5_000 });
    const loops = 3;
    const stop = new AbortController();
    const locks = Array.from({ length: loops }, (_, at) => lockPool(db.url, `loop ${at}`, quiet));
    // Every pass waits until all hold their lock, then queries the shared pool:
    // with the locks taken from that pool, it would wait forever.
    let started = 0;
    let allStarted: () => void = () => undefined;
    const all = new Promise<void>((resolve) => {
        allStarted = resolve;
    });
    const ran: number[] = [];
    const failures: unknown[] = [];
    const running = locks.map((locking, at) =>
        runExclusively(
            `loop ${at}`,
            locking,
            9_000 + at,
            async () => {
                started += 1;
                if (started === loops) {
                    allStarted();
                }
                // Once the test gives up, a pass that waits ends, so a failure does not hang the run.
                await Promise.race([all, new Promise((resolve) => stop.signal.addEventListener('abort', resolve, { once: true }))]);
                if (stop.signal.aborted) {
                    return;
                }
                await shared.query('select 1');
                ran.push(at);
                if (ran.length === loops) {
                    stop.abort();
                }
            },
            10,
            stop.signal,
            (entry) => failures.push(entry),
        ),
    );
    const timer = new AbortController();
    const timedOut = sleep(10_000, 'timed out' as const, { signal: timer.signal }).catch(() => 'cancelled' as const);
    const outcome = await Promise.race([Promise.all(running).then(() => 'done' as const), timedOut]);
    timer.abort();
    stop.abort();
    await Promise.all(locks.map((locking) => locking.end()));
    await shared.end();
    assert.equal(outcome, 'done');
    assert.deepEqual([...ran].sort(), [0, 1, 2]);
    assert.deepEqual(failures, []);
});

test('two replicas with the same lock never run a pass at the same time', async () => {
    const stop = new AbortController();
    const replicas = [lockPool(db.url, 'replica a', quiet), lockPool(db.url, 'replica b', quiet)];
    let active = 0;
    let most = 0;
    let passes = 0;
    const running = replicas.map((locking) =>
        runExclusively(
            'pass',
            locking,
            9_100,
            async () => {
                active += 1;
                most = Math.max(most, active);
                await sleep(30);
                active -= 1;
                passes += 1;
                if (passes >= 6) {
                    stop.abort();
                }
            },
            1,
            stop.signal,
            quiet,
        ),
    );
    await Promise.all(running);
    await Promise.all(replicas.map((locking) => locking.end()));
    assert.equal(most, 1);
    assert.ok(passes >= 6);
});
