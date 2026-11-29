/**
 * Background passes that only one replica runs at a time, under a Postgres
 * session advisory lock (ARCHITECTURE.md, decision 191).
 */
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

type Log = (entry: Record<string, unknown>) => void;

/**
 * The connection a loop holds its lock on, apart from the pool its pass and
 * the API use. A lock taken from that pool would hold one of its connections
 * for the whole pass, which then waits for another: with as many loops as
 * the pool has connections, one replica holding every lock waits forever.
 * One connection, opened again after a failover or once idle.
 */
export function lockPool(databaseUrl: string, name: string, log: Log): pg.Pool {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    // A failover ends an idle connection; without a listener the 'error' event would end the process.
    pool.on('error', (error) => log({ msg: `${name} lock connection lost`, error: error.message }));
    return pool;
}

/**
 * Runs `pass` every interval until stopped. Both replicas run the loop; a
 * session advisory lock on `locks`, a pool of its own (see lockPool), lets
 * only one of them do a pass at a time. A failed pass is logged and the next
 * one retries.
 */
export async function runExclusively(
    name: string,
    locks: pg.Pool,
    lock: number,
    pass: () => Promise<void>,
    intervalMs: number,
    signal: AbortSignal,
    log: Log,
): Promise<void> {
    while (!signal.aborted) {
        const connected = await locks.connect().then(
            (client) => ({ ok: true as const, client }),
            (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }),
        );
        if (!connected.ok) {
            // E.g. our Database is failing over: wait for the next pass.
            log({ msg: `${name} pass skipped: no database connection`, error: connected.error });
            await sleep(intervalMs, undefined, { signal }).catch(() => undefined);
            continue;
        }
        const { client } = connected;
        const attempt = client
            .query<{ locked: boolean }>('select pg_try_advisory_lock($1) as locked', [lock])
            .then(async ({ rows }) => {
                if (rows[0]?.locked === true) {
                    await pass().finally(() => client.query('select pg_advisory_unlock($1)', [lock]));
                }
            });
        await attempt.then(
            () => client.release(),
            (error: unknown) => {
                log({ msg: `${name} pass failed`, error: error instanceof Error ? error.message : String(error) });
                // The connection may hold the lock in an unknown state; do not reuse it.
                client.release(true);
            },
        );
        await sleep(intervalMs, undefined, { signal }).catch(() => undefined);
    }
}
