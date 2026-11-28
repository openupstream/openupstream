/**
 * The record of the key API's calls (ARCHITECTURE.md, decision 169): one
 * row per call of a Service or Job on a Key of its Project, kept
 * KEY_CALL_RETENTION_DAYS days, and one row per minute for the calls a
 * caller made above the rate limit.
 */
import { KEY_CALL_LIMITS, type KeyCall } from '@openupstream/sdk';
import type { CallOutcome, KeyOperation, RecordedCall } from './api.js';
import type { Db } from '../secrets/store.js';
import type { KeyCaller } from './store.js';

/** A call's row; the Service's or Job's name is read as it is now, and kept. */
export async function recordKeyCall(db: Db, call: RecordedCall): Promise<void> {
    await db.query(
        `insert into key_calls (key_id, key_version, holder, holder_id, holder_name, operation, outcome, calls, context)
         values ($1, $2, $3, $4,
                 ${call.caller.holder === 'service' ? '(select name from services where id = $4)' : '(select name from jobs where id = $4)'},
                 $5, $6, $7, $8)`,
        [call.keyId, call.version, call.caller.holder, call.caller.id, call.operation, call.outcome, call.calls, call.context === null ? null : JSON.stringify(call.context)],
    );
}

interface CallRow {
    id: string;
    called_at: Date;
    key_version: number | null;
    holder: 'service' | 'job';
    holder_id: string;
    holder_name: string | null;
    operation: KeyOperation;
    outcome: CallOutcome;
    calls: number;
    context: Record<string, string> | null;
}

const toCall = (row: CallRow): KeyCall => ({
    id: row.id,
    at: row.called_at.toISOString(),
    holder: row.holder,
    holderId: row.holder_id,
    holderName: row.holder_name,
    operation: row.operation,
    outcome: row.outcome,
    version: row.key_version,
    calls: row.calls,
    context: row.context,
});

/** A Key's calls, newest first: at most `limit`, those before the call `before` when given. Undefined: no such Key in the Project. */
export async function listKeyCalls(db: Db, projectId: string, keyId: string, limit: number, before?: string): Promise<readonly KeyCall[] | undefined> {
    const key = await db.query('select 1 from keys where id = $1 and project_id = $2', [keyId, projectId]);
    if (key.rowCount !== 1) {
        return undefined;
    }
    const { rows } = await db.query<CallRow>(
        `select id, called_at, key_version, holder, holder_id, holder_name, operation, outcome, calls, context
         from key_calls where key_id = $1 and ($3::bigint is null or id < $3) order by id desc limit $2`,
        [keyId, Math.min(limit, KEY_CALL_LIMITS.maxListed), before ?? null],
    );
    return rows.map(toCall);
}

/** Rows one delete statement of the purge takes, and statements per pass: a busy Key ages out millions of rows a day. */
export const PURGE_BATCH = 10_000;
export const PURGE_BATCHES = 20;

/**
 * Deletes records older than the retention, in batches so that no single
 * statement runs long; what is left after PURGE_BATCHES goes with the next
 * pass. Returns how many were deleted.
 */
export async function purgeOldKeyCalls(db: Db, batch: number = PURGE_BATCH, batches: number = PURGE_BATCHES): Promise<number> {
    const purgeBatch = async (done: number, left: number): Promise<number> => {
        const purged = await db.query(
            `delete from key_calls where id in
                 (select id from key_calls where called_at < now() - interval '${KEY_CALL_LIMITS.retentionDays} days' order by called_at limit $1)`,
            [batch],
        );
        const count = purged.rowCount ?? 0;
        return count < batch || left <= 1 ? done + count : purgeBatch(done + count, left - 1);
    };
    return purgeBatch(0, batches);
}

/**
 * Counts the calls above the rate limit in memory and writes them once per
 * interval: one row per caller, Key and operation with how many there were.
 * Calls on a name that is no Key of the Project are counted but have no
 * record to go into, and are dropped.
 */
export function limitedCalls(deps: {
    readonly keyIdOf: (caller: KeyCaller, name: string) => Promise<string | undefined>;
    readonly record: (call: RecordedCall) => Promise<void>;
    readonly log?: (entry: Record<string, unknown>) => void;
}) {
    let counts = new Map<string, { caller: KeyCaller; name: string; operation: KeyOperation; calls: number }>();
    return {
        note(caller: KeyCaller, name: string, operation: KeyOperation): void {
            const id = `${caller.projectId}/${caller.holder}/${caller.id}/${name}/${operation}`;
            const known = counts.get(id);
            counts.set(id, { caller, name, operation, calls: (known?.calls ?? 0) + 1 });
        },
        /** Writes what was counted since the last flush. Never rejects: a count that cannot be written is logged and dropped. */
        async flush(): Promise<void> {
            const pending = [...counts.values()];
            counts = new Map();
            for (const { caller, name, operation, calls } of pending) {
                await deps
                    .keyIdOf(caller, name)
                    .then((keyId) => (keyId === undefined ? undefined : deps.record({ caller, keyId, version: null, operation, outcome: 'rate-limited', context: null, calls })))
                    .catch((error: unknown) => deps.log?.({ msg: 'key api: cannot record rate-limited calls', calls, error: error instanceof Error ? error.message : String(error) }));
            }
        },
    };
}
