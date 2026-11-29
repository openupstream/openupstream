/** The task queue in Postgres, through the Project's Pooler (DATABASE_URL). */
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Progress, Task, TaskQueue } from './tasks.js';

const SCHEMA = [
    `create table if not exists tasks (
        id bigint generated always as identity primary key,
        batch uuid not null,
        payload text not null,
        result text,
        worker text,
        created_at timestamptz not null default now(),
        done_at timestamptz
    )`,
    'create index if not exists tasks_open on tasks (id) where done_at is null',
    'create index if not exists tasks_batch on tasks (batch)',
    'create index if not exists tasks_done_at on tasks (done_at) where done_at is not null',
];

/** Any number shared by the worker and its jobs: they create the table one at a time. */
const SCHEMA_LOCK = 4_242_002;

/**
 * Runs `steps` in one transaction on one connection. On a failure it rolls
 * back, drops the connection, which may be the broken part, and rejects.
 */
async function inTransaction<T>(pool: pg.Pool, steps: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    return client
        .query('begin')
        .then(() => steps(client))
        .then(async (value) => {
            await client.query('commit');
            client.release();
            return value;
        })
        .catch(async (error: unknown) => {
            await client.query('rollback').catch(() => undefined);
            client.release(true);
            throw error;
        });
}

/** The demo's containers that use the table, and what each may do with it: no more than its statements below need. */
export const RIGHTS = {
    // Takes a task with `select … for update` and stores its result.
    worker: 'select, update',
    // Adds tasks and reads how its batch stands.
    enqueue: 'select, insert',
    // Deletes done tasks; the `where` reads the column.
    cleanup: 'select, delete',
} as const;
export type Part = keyof typeof RIGHTS;

/** A Postgres role name as the platform makes them. It is quoted too, where it goes into a statement. */
const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export type Roles = Readonly<Partial<Record<Part, string>>>;

/** `worker=svc_worker enqueue=job_enqueue` as which role does what; what is wrong with the arguments otherwise. */
export function parseRoles(args: readonly string[]): { readonly ok: true; readonly value: Roles } | { readonly ok: false; readonly error: string } {
    const pairs = args.map((arg) => arg.split('='));
    const wrong = pairs.find(([part, role, ...rest]) => !Object.hasOwn(RIGHTS, part ?? '') || !ROLE_NAME.test(role ?? '') || rest.length > 0);
    const twice = pairs.map(([part]) => part).find((part, at, parts) => parts.indexOf(part) !== at);
    if (wrong === undefined && twice !== undefined) {
        return { ok: false, error: `${twice} is named twice: one role per part` };
    }
    return wrong === undefined
        ? { ok: true, value: Object.fromEntries(pairs) as Roles }
        : { ok: false, error: `${wrong.join('=')}: expected <part>=<role> with a part of ${Object.keys(RIGHTS).join(', ')} and a Postgres role name` };
}

/** Those of `roles` that do not exist, asked up to `tries` times with `wait` in between. */
export async function awaitRoles(pool: pg.Pool, roles: readonly string[], options: { readonly tries: number; readonly wait: () => Promise<void> }): Promise<string[]> {
    const { rows } = await pool.query<{ rolname: string }>('select rolname from pg_roles where rolname = any ($1::text[])', [[...roles]]);
    const missing = roles.filter((role) => !rows.some((row) => row.rolname === role));
    if (missing.length === 0 || options.tries <= 1) {
        return missing;
    }
    await options.wait();
    return awaitRoles(pool, missing, { ...options, tries: options.tries - 1 });
}

/**
 * Creates the table and gives each role in `roles` its part's rights on
 * it, and no others it had. Run by the Database's owner; may run any
 * number of times. A
 * transaction-level lock, since PgBouncer in transaction mode gives no
 * session to hold one across statements.
 */
export const migrate = (pool: pg.Pool, roles: Roles = {}): Promise<void> =>
    inTransaction(pool, async (client) => {
        await client.query('select pg_advisory_xact_lock($1)', [SCHEMA_LOCK]);
        for (const statement of SCHEMA) {
            await client.query(statement);
        }
        for (const [part, role] of Object.entries(roles) as [Part, string][]) {
            // A grant takes no parameter: Postgres quotes the name into the statements. What the role had on the
            // table goes first, so a right taken out of RIGHTS is taken from the role too.
            const { rows } = await client.query<{ revoke: string; grant: string }>(
                `select format('revoke all on tasks from %I', $1::text) as revoke, format('grant ${RIGHTS[part]} on tasks to %I', $1::text) as grant`,
                [role],
            );
            await client.query(rows[0]?.revoke ?? '');
            await client.query(rows[0]?.grant ?? '');
        }
    });

/**
 * The queue on the table `migrate` made; `worker` names who did a task,
 * the pod's hostname on the platform. It creates nothing: on the platform
 * its role has no right to.
 */
export function postgresQueue(pool: pg.Pool, worker: string): TaskQueue {
    return {
        takeOne: (work) =>
            inTransaction(pool, async (client) => {
                const { rows } = await client.query<Task>(
                    'select id, payload from tasks where done_at is null order by id limit 1 for update skip locked',
                );
                const task = rows[0];
                if (task === undefined) {
                    return false;
                }
                const result = await work(task);
                await client.query('update tasks set result = $2, worker = $3, done_at = now() where id = $1', [task.id, result, worker]);
                return true;
            }),
        enqueue: async (count) => {
            const batch = randomUUID();
            await pool.query(
                `insert into tasks (batch, payload) select $1, 'task ' || n || ' of ' || $2::int from generate_series(1, $2::int) as n`,
                [batch, count],
            );
            return batch;
        },
        progress: async (batch): Promise<Progress> => {
            // The open tasks are the group without a worker.
            const { rows } = await pool.query<{ worker: string | null; tasks: number }>(
                'select worker, count(*)::int as tasks from tasks where batch = $1 group by worker order by worker',
                [batch],
            );
            const done = rows.filter((row): row is { worker: string; tasks: number } => row.worker !== null);
            return {
                done: done.reduce((sum, row) => sum + row.tasks, 0),
                open: rows.find((row) => row.worker === null)?.tasks ?? 0,
                byWorker: Object.fromEntries(done.map((row) => [row.worker, row.tasks])),
            };
        },
        deleteDone: async (hours) =>
            (await pool.query('delete from tasks where done_at < now() - make_interval(hours => $1)', [hours])).rowCount ?? 0,
    };
}
