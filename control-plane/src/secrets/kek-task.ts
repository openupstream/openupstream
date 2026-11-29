/**
 * The task "save the key-encryption key" (ARCHITECTURE.md, decision 180).
 * The key is in no backup; an admin copies it out of the dashboard and
 * confirms with its SHA-256, which proves the copy is this key without the
 * key being sent back.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { KeyEncryptionKeyTask } from '@openupstream/sdk';
import type { KeyEncryptionKey } from './envelope.js';
import type { Db } from './store.js';

/** The key as the Secret `secrets-kek` holds it (`SECRETS_KEK`): base64 of its 32 bytes. */
export const kekText = (kek: KeyEncryptionKey): string => kek.key.toString('base64');

/**
 * SHA-256, in hex, of the key's base64 text: what `shasum -a 256` prints
 * for the saved value (docs/runbooks/recover-control-plane.md).
 */
export const kekSha256 = (kek: KeyEncryptionKey): string => createHash('sha256').update(kekText(kek)).digest('hex');

/** Whether `claimed` is the key's SHA-256; spaces around it and upper case are a paste's, not a difference. */
export function isKekSha256(kek: KeyEncryptionKey, claimed: string): boolean {
    const given = Buffer.from(claimed.trim().toLowerCase());
    const own = Buffer.from(kekSha256(kek));
    return given.length === own.length && timingSafeEqual(given, own);
}

interface SavedRow {
    confirmed_by: string;
    confirmed_email: string | null;
    confirmed_at: Date;
}

/** The task for the key the control plane runs with: open until someone confirmed that key id. */
export async function kekTask(db: Db, kek: KeyEncryptionKey): Promise<KeyEncryptionKeyTask> {
    const { rows } = await db.query<SavedRow>(`select confirmed_by, confirmed_email, confirmed_at from kek_saved where kek_id = $1`, [kek.id]);
    const [row] = rows;
    return {
        id: kek.id,
        saved: row === undefined ? null : { by: row.confirmed_email ?? row.confirmed_by, at: row.confirmed_at.toISOString() },
    };
}

/** Records that `by` saved the key; the first confirmation of a key id stays. */
export async function confirmKekSaved(db: Db, kek: KeyEncryptionKey, by: { readonly subject: string; readonly email: string | undefined }): Promise<KeyEncryptionKeyTask> {
    await db.query(`insert into kek_saved (kek_id, confirmed_by, confirmed_email) values ($1, $2, $3) on conflict (kek_id) do nothing`, [
        kek.id,
        by.subject,
        by.email ?? null,
    ]);
    return kekTask(db, kek);
}
