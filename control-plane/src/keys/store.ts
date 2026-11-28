/**
 * The Keys store (ARCHITECTURE.md, decision 167; docs/adr/0012-keys.md): a
 * Key's versions, each 32 random bytes sealed with its Project's data key
 * (../secrets), in the control plane's Database.
 *
 * Material never leaves this module except through openKeyMaterial, which
 * the key API uses to encrypt and decrypt.
 */
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { KEY_LIMITS, type Key } from '@openupstream/sdk';
import { ACCOUNT_HELD, unlessCodes } from '../db/errors.js';
import { inTransaction } from '../db/transaction.js';
import { type Result, err, ok } from '../result.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { type Db, type SecretStoreError, openProjectValue, sealProjectValue } from '../secrets/store.js';

const MATERIAL_BYTES = 32;
/** How long a deleted Key can be restored, as a Postgres interval. */
const DELETION_WAIT = `${KEY_LIMITS.deletionDays} days`;

export type KeyStoreError =
    | { readonly kind: 'not-found' }
    | { readonly kind: 'name-taken'; readonly name: string }
    | { readonly kind: 'too-many'; readonly limit: number }
    | { readonly kind: 'too-many-versions'; readonly limit: number }
    | { readonly kind: 'held' }
    | { readonly kind: 'pending-deletion' }
    | { readonly kind: 'not-pending-deletion' }
    | { readonly kind: 'sealing'; readonly error: SecretStoreError };

interface KeyRow {
    id: string;
    project_id: string;
    name: string;
    created_at: Date;
    deleted_at: Date | null;
    deletes_at: Date | null;
    version: number;
    rotated_at: Date;
}

/** A Key with its newest version; `deletes_at` is when a deleted one is erased. */
const SELECT_KEY = `
    select k.id, k.project_id, k.name, k.created_at, k.deleted_at,
           k.deleted_at + interval '${DELETION_WAIT}' as deletes_at, v.version, v.created_at as rotated_at
    from keys k
    join lateral (select version, created_at from key_versions where key_id = k.id order by version desc limit 1) v on true`;

const toKey = (row: KeyRow): Key => ({
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    version: row.version,
    state: row.deleted_at === null ? 'active' : 'pending-deletion',
    deletesAt: row.deletes_at === null ? null : row.deletes_at.toISOString(),
    createdAt: row.created_at.toISOString(),
    rotatedAt: row.rotated_at.toISOString(),
});

/** What a version's material is sealed under: it contains a `/`, so it never equals a Secret's name. */
const materialName = (keyId: string, version: number): string => `key/${keyId}/${version}`;

async function addVersion(
    db: Db,
    kek: KeyEncryptionKey,
    projectId: string,
    keyId: string,
    version: number,
): Promise<Result<void, KeyStoreError>> {
    const sealed = await sealProjectValue(db, kek, projectId, materialName(keyId, version), randomBytes(MATERIAL_BYTES).toString('base64'));
    if (!sealed.ok) {
        return err(sealed.error.kind === 'project-not-found' ? { kind: 'not-found' } : { kind: 'sealing', error: sealed.error });
    }
    await db.query('insert into key_versions (key_id, version, material) values ($1, $2, $3)', [keyId, version, sealed.value]);
    return ok(undefined);
}

/** The Project's Keys by name, those pending deletion included. */
export async function listKeys(db: Db, projectId: string): Promise<readonly Key[]> {
    const result = await db.query<KeyRow>(`${SELECT_KEY} where k.project_id = $1 order by k.name`, [projectId]);
    return result.rows.map(toKey);
}

export async function getKey(db: Db, projectId: string, id: string): Promise<Key | undefined> {
    const result = await db.query<KeyRow>(`${SELECT_KEY} where k.project_id = $1 and k.id = $2`, [projectId, id]);
    const row = result.rows[0];
    return row === undefined ? undefined : toKey(row);
}

/**
 * Creates a Key with its first version. The Project's row is locked first
 * (not against inserts of its other Resources, which only need its key to
 * stay), so two creates count each other against the limit; a Key pending
 * deletion still counts and still holds its name, since it can be
 * restored. An Account with a Hold gets none (the schema's trigger).
 */
export async function createKey(pool: pg.Pool, kek: KeyEncryptionKey, projectId: string, name: string): Promise<Result<Key, KeyStoreError>> {
    return inTransaction(
        pool,
        async (client): Promise<Result<Key, KeyStoreError>> => {
            const project = await client.query('select 1 from projects where id = $1 and deleted_at is null for no key update', [projectId]);
            if (project.rowCount !== 1) {
                return err({ kind: 'not-found' });
            }
            const count = await client.query<{ count: string }>('select count(*) from keys where project_id = $1', [projectId]);
            if (Number(count.rows[0]?.count) >= KEY_LIMITS.maxPerProject) {
                return err({ kind: 'too-many', limit: KEY_LIMITS.maxPerProject });
            }
            const inserted = await unlessCodes<pg.QueryResult<{ id: string }>, KeyStoreError>(
                client.query<{ id: string }>('insert into keys (project_id, name) values ($1, $2) on conflict (project_id, name) do nothing returning id', [
                    projectId,
                    name,
                ]),
                { [ACCOUNT_HELD]: { kind: 'held' } },
            );
            if (!inserted.ok) {
                return inserted;
            }
            const id = inserted.value.rows[0]?.id;
            if (id === undefined) {
                return err({ kind: 'name-taken', name });
            }
            const added = await addVersion(client, kek, projectId, id, 1);
            if (!added.ok) {
                return added;
            }
            const key = await getKey(client, projectId, id);
            return key === undefined ? err({ kind: 'not-found' }) : ok(key);
        },
        (result) => result.ok,
    );
}

/** Adds a version, which encrypting uses from now on; older ones keep decrypting. The Key's row is locked, so two rotations get two numbers. */
export async function rotateKey(pool: pg.Pool, kek: KeyEncryptionKey, projectId: string, id: string): Promise<Result<Key, KeyStoreError>> {
    return inTransaction(
        pool,
        async (client): Promise<Result<Key, KeyStoreError>> => {
            const locked = await client.query<{ deleted_at: Date | null }>(
                'select deleted_at from keys where id = $1 and project_id = $2 for update',
                [id, projectId],
            );
            const row = locked.rows[0];
            if (row === undefined) {
                return err({ kind: 'not-found' });
            }
            if (row.deleted_at !== null) {
                return err({ kind: 'pending-deletion' });
            }
            const newest = await client.query<{ version: number }>('select max(version) as version from key_versions where key_id = $1', [id]);
            const next = (newest.rows[0]?.version ?? 0) + 1;
            if (next > KEY_LIMITS.maxVersions) {
                return err({ kind: 'too-many-versions', limit: KEY_LIMITS.maxVersions });
            }
            const added = await addVersion(client, kek, projectId, id, next);
            if (!added.ok) {
                return added;
            }
            const key = await getKey(client, projectId, id);
            return key === undefined ? err({ kind: 'not-found' }) : ok(key);
        },
        (result) => result.ok,
    );
}

/** Marks the Key pending deletion; one that already is keeps its date. Undefined: no such Key. */
export async function scheduleKeyDeletion(db: Db, projectId: string, id: string): Promise<Key | undefined> {
    await db.query('update keys set deleted_at = now() where id = $1 and project_id = $2 and deleted_at is null', [id, projectId]);
    return getKey(db, projectId, id);
}

/**
 * Takes a Key out of pending deletion, while its wait lasts. Once the wait
 * is over the Key counts as erased, also before the cleanup has got to it:
 * `deletesAt` is a promise to whoever deleted it.
 */
export async function restoreKey(db: Db, projectId: string, id: string): Promise<Result<Key, KeyStoreError>> {
    const restored = await db.query(
        `update keys set deleted_at = null where id = $1 and project_id = $2 and deleted_at >= now() - interval '${DELETION_WAIT}'`,
        [id, projectId],
    );
    const key = await getKey(db, projectId, id);
    if (key === undefined || (restored.rowCount !== 1 && key.state === 'pending-deletion')) {
        return err({ kind: 'not-found' });
    }
    return restored.rowCount === 1 ? ok(key) : err({ kind: 'not-pending-deletion' });
}

/** Erases the Keys whose deletion wait is over, with their versions: what they encrypted is unreadable from then on. Returns how many. */
export async function purgeDeletedKeys(db: Db): Promise<number> {
    const purged = await db.query(`delete from keys where deleted_at < now() - interval '${DELETION_WAIT}'`);
    return purged.rowCount ?? 0;
}

/** The 32 bytes of one version of a live Key, for the key API. A Key pending deletion gives none. */
export async function openKeyMaterial(
    db: Db,
    kek: KeyEncryptionKey,
    projectId: string,
    id: string,
    version: number,
): Promise<Result<Buffer, KeyStoreError>> {
    const stored = await db.query<{ material: Buffer; deleted_at: Date | null }>(
        `select v.material, k.deleted_at from key_versions v join keys k on k.id = v.key_id
         where k.id = $1 and k.project_id = $2 and v.version = $3`,
        [id, projectId, version],
    );
    const row = stored.rows[0];
    if (row === undefined) {
        return err({ kind: 'not-found' });
    }
    if (row.deleted_at !== null) {
        return err({ kind: 'pending-deletion' });
    }
    const opened = await openProjectValue(db, kek, projectId, materialName(id, version), row.material);
    if (!opened.ok) {
        return err({ kind: 'sealing', error: opened.error });
    }
    const material = Buffer.from(opened.value, 'base64');
    return material.length === MATERIAL_BYTES ? ok(material) : err({ kind: 'sealing', error: { kind: 'envelope', projectId, error: { kind: 'malformed' } } });
}
