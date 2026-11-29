/**
 * worker: a Service without a port (ARCHITECTURE.md, decisions 30 and 98)
 * that takes tasks from a queue in its Project's Database with
 * `FOR UPDATE SKIP LOCKED` (decision 8), so any number of replicas share
 * the work and a task is done once. The image's default command; the
 * `migrate`, `enqueue` and `cleanup` Jobs run the same image with another
 * command. It connects with a role of its own, which may read and update
 * tasks and nothing else (./migrate.ts).
 *
 * WORK_MS (default 100) is how long a task takes, so the share of each
 * replica shows.
 */
import { hostname } from 'node:os';
import { log } from '../shared/http.js';
import { poolFromEnv } from '../shared/database.js';
import { postgresQueue } from './store.js';
import { type Task, digest, parseWhole, runWorker, sleep } from './tasks.js';

const pool = poolFromEnv(2);
if (pool === undefined) {
    log({ msg: 'DATABASE_URL is not set: name a Database on the deploy (--database main)' });
    process.exit(1);
}
const workMs = parseWhole(process.env['WORK_MS'], 'WORK_MS', 100, 0, 60_000);
if (!workMs.ok) {
    log({ msg: workMs.error });
    process.exit(1);
}

const worker = hostname();
const stop = new AbortController();
// The platform sends SIGTERM on a rollout or a scale down: finish the task at hand, then end.
process.on('SIGTERM', () => {
    log({ msg: 'stopping after the task at hand' });
    stop.abort();
});

// The table is the `migrate` Job's to make (./migrate.ts). Started during a failover, or before that Job ran, the
// loop below logs and tries again rather than crashing.
const queue = postgresQueue(pool, worker);
log({ msg: 'worker started', worker });
const work = async (task: Task): Promise<string> => {
    log({ msg: 'task taken', id: task.id, worker });
    await sleep(workMs.value);
    return digest(task.payload);
};
const done = await runWorker(queue, work, { signal: stop.signal, idleMs: 1000, retryMs: 2000, log });
log({ msg: 'worker stopped', done });
await pool.end();
