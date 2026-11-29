/**
 * Changes to the rows the Databases, Services and Jobs operators apply (ARCHITECTURE.md,
 * decision 178), heard on the Postgres channel `operator_rows`, which a
 * trigger on each table they are read from notifies (migrations
 * 1765000000000 and 1765100000000). The internal API's long-polls wait on them, so an
 * operator learns of a change within a second instead of at its next pass.
 *
 * One connection of its own per replica: LISTEN needs a session, which the
 * pool's connections are not kept for. The control plane connects to its
 * Database's primary directly, not through the Pooler, whose transaction
 * mode would not keep one. A failover ends the connection; it connects
 * again, and counts that as a change, since notifications sent meanwhile
 * are lost. Nothing is lost for good either way: the operators' full pass
 * every 30 s stays (decision 54).
 */
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

export const OPERATOR_ROWS_CHANNEL = 'operator_rows';

export interface Changes {
    /** Goes up by one with every change heard (or connection made). */
    version(): number;
    /**
     * Resolves once the version is above `seen`, at once if it is
     * already; `timeout` after `timeoutMs` or when `signal` aborts.
     */
    after(seen: number, timeoutMs: number, signal?: AbortSignal): Promise<'changed' | 'timeout'>;
}

/** What `listen` needs of a connection: pg.Client's subset. */
export interface ListenClient {
    connect(): Promise<unknown>;
    query(text: string): Promise<unknown>;
    on(event: 'notification', listener: (message: { channel: string }) => void): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
    on(event: 'end', listener: () => void): unknown;
    end(): Promise<void>;
}

/** The version and its waiters, without the connection. */
export function changeCounter(): Changes & { readonly bump: () => void } {
    let version = 0;
    const waiters = new Set<() => void>();
    return {
        version: () => version,
        bump: () => {
            version += 1;
            for (const wake of [...waiters]) {
                wake();
            }
        },
        after: (seen, timeoutMs, signal) =>
            version > seen
                ? Promise.resolve('changed')
                : new Promise((resolve) => {
                      const done = (outcome: 'changed' | 'timeout') => {
                          waiters.delete(changed);
                          clearTimeout(timer);
                          signal?.removeEventListener('abort', stopped);
                          resolve(outcome);
                      };
                      const changed = () => done('changed');
                      const stopped = () => done('timeout');
                      const timer = setTimeout(stopped, timeoutMs);
                      waiters.add(changed);
                      if (signal?.aborted === true) {
                          stopped();
                      } else {
                          signal?.addEventListener('abort', stopped, { once: true });
                      }
                  }),
    };
}

/** The longest wait between two attempts to connect again. */
const MAX_RETRY_MS = 10_000;

/**
 * Listens until `signal` aborts, connecting again with a growing wait
 * (1 s up to 10 s) whenever the connection fails or ends.
 */
export function listenForChanges(
    connect: () => ListenClient,
    log: (entry: Record<string, unknown>) => void,
    signal: AbortSignal,
    { firstRetryMs = 1_000 } = {},
): Changes {
    const counter = changeCounter();
    const stopped = new Promise<string>((resolve) => signal.addEventListener('abort', () => resolve('stopped'), { once: true }));
    const run = async () => {
        let retryMs = firstRetryMs;
        while (!signal.aborted) {
            const client = connect();
            const ended = new Promise<string>((resolve) => {
                client.on('error', (error) => resolve(error.message));
                client.on('end', () => resolve('connection ended'));
            });
            client.on('notification', (message) => {
                if (message.channel === OPERATOR_ROWS_CHANNEL) {
                    counter.bump();
                }
            });
            const listening = await client
                .connect()
                .then(() => client.query(`listen ${OPERATOR_ROWS_CHANNEL}`))
                .then(
                    () => undefined,
                    (error: unknown) => (error instanceof Error ? error.message : String(error)),
                );
            if (listening === undefined) {
                // What changed while it was not listening was not heard.
                counter.bump();
                retryMs = firstRetryMs;
                const reason = await Promise.race([ended, stopped]);
                if (reason !== 'stopped') {
                    log({ msg: 'operator rows: listening ended, connecting again', error: reason });
                }
            } else {
                log({ msg: 'operator rows: cannot listen', error: listening });
            }
            await client.end().catch(() => undefined);
            if (signal.aborted) {
                return;
            }
            await sleep(retryMs, undefined, { signal }).catch(() => undefined);
            retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
        }
    };
    void run();
    return { version: counter.version, after: counter.after };
}

/** A connection to the control plane's own Database, for `listenForChanges`. */
export const pgListenClient =
    (databaseUrl: string) =>
    (): ListenClient =>
        new pg.Client({ connectionString: databaseUrl });
