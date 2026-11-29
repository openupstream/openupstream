/**
 * Naming a Secret in a definition and deleting a Secret exclude each other
 * (decision 170): both take this lock of the Project, so a definition never
 * comes to name a Secret that was deleted between its check and its write
 * (deleteSecret in ../secrets/store.ts).
 */
import type pg from 'pg';
import { inTransaction } from '../db/transaction.js';
import { type Result, err, ok } from '../result.js';
import { environmentLockSql, unknownSecrets } from '../secrets/store.js';

/**
 * Runs `write`, which stores a definition naming `names`, while no Secret
 * of the Project can be deleted; `unknown` instead, without writing, when
 * the Project has not all of them. `write` runs on a connection of its
 * own, so it is committed when this returns.
 */
export async function whileNaming<T>(
    pool: pg.Pool,
    projectId: string,
    names: readonly string[] | undefined,
    write: () => Promise<T>,
): Promise<Result<T, { readonly unknown: readonly string[] }>> {
    if (names === undefined || names.length === 0) {
        return ok(await write());
    }
    return inTransaction(
        pool,
        async (client) => {
            await client.query(`select ${environmentLockSql('$1')}`, [projectId]);
            const unknown = await unknownSecrets(client, projectId, names);
            return unknown.length > 0 ? err({ unknown }) : ok(await write());
        },
        () => true,
    );
}
