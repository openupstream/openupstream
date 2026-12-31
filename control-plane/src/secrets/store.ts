/**
 * The Secrets store: Secret values encrypted with their Project's data key
 * (./envelope.ts) in the control plane's Database.
 *
 * A Project's data key is created with its first Secret. Values never leave
 * this module except through readSecretValues, which the Secrets operator
 * uses to render the Project's Kubernetes Secret.
 */
import type pg from 'pg';
import { inTransaction } from '../db/transaction.js';
import { ENVIRONMENT_LIMITS, SECRET_NAME, SECRETS_MAX_PER_PROJECT, type Secret, type SecretInput } from '@openupstream/sdk';
import { type Result, err, ok } from '../result.js';
import {
    CIPHERTEXT_OVERHEAD_BYTES,
    type DataKey,
    type EnvelopeError,
    type KeyEncryptionKey,
    decryptProjectBytes,
    decryptSecretValue,
    encryptProjectBytes,
    encryptSecretValue,
    generateDataKey,
    unwrapDataKey,
    wrapDataKey,
} from './envelope.js';

export type Db = pg.Pool | pg.PoolClient;

export type SecretStoreError =
    | { readonly kind: 'project-not-found'; readonly projectId: string }
    | { readonly kind: 'invalid-name'; readonly name: string }
    | { readonly kind: 'too-large'; readonly projectId: string; readonly bytes: number }
    | { readonly kind: 'too-many'; readonly projectId: string }
    | { readonly kind: 'envelope'; readonly projectId: string; readonly error: EnvelopeError };

interface SecretRow {
    id: string;
    project_id: string;
    name: string;
    created_at: Date;
    updated_at: Date;
    used_by: Secret['usedBy'];
}

/**
 * A Secret's columns with the Services, Jobs and Functions of its Project
 * that name it (decision 170), Services first, then Jobs, then Functions,
 * each by name; over the table aliased `s`.
 */
const SECRET_COLUMNS = `s.id, s.project_id, s.name, s.created_at, s.updated_at,
    coalesce(
        (select json_agg(json_build_object('kind', u.kind, 'id', u.id, 'name', u.name) order by u.ord, u.name)
         from (select 'service' as kind, 1 as ord, id, name from services where project_id = s.project_id and s.name = any (secret_names)
               union all
               select 'job', 2, id, name from jobs where project_id = s.project_id and s.name = any (secret_names)
               union all
               select 'function', 3, id, name from functions where project_id = s.project_id and s.name = any (secret_names)) u),
        '[]'::json
    ) as used_by`;

const toSecret = (row: SecretRow): Secret => ({
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    usedBy: row.used_by,
});

async function projectExists(db: Db, projectId: string): Promise<boolean> {
    const result = await db.query('select 1 from projects where id = $1', [projectId]);
    return result.rowCount === 1;
}

async function readDataKey(
    db: Db,
    kek: KeyEncryptionKey,
    projectId: string,
): Promise<Result<DataKey | undefined, SecretStoreError>> {
    const result = await db.query<{ kek_id: string; wrapped_key: Buffer }>(
        'select kek_id, wrapped_key from project_data_keys where project_id = $1',
        [projectId],
    );
    const row = result.rows[0];
    if (!row) {
        return ok(undefined);
    }
    const dataKey = unwrapDataKey(kek, { kekId: row.kek_id, wrapped: row.wrapped_key }, projectId);
    return dataKey.ok ? dataKey : err({ kind: 'envelope', projectId, error: dataKey.error });
}

/**
 * The Project's data key, created on first use. Safe against concurrent first
 * use. A Project that does not exist gets no key; one deleted concurrently can
 * still make a later statement fail with a foreign key error.
 */
async function dataKeyFor(db: Db, kek: KeyEncryptionKey, projectId: string): Promise<Result<DataKey, SecretStoreError>> {
    const existing = await readDataKey(db, kek, projectId);
    if (!existing.ok) {
        return existing;
    }
    if (existing.value) {
        return ok(existing.value);
    }
    const wrapped = wrapDataKey(kek, generateDataKey(), projectId);
    await db.query(
        `insert into project_data_keys (project_id, kek_id, wrapped_key)
         select id, $2, $3 from projects where id = $1
         on conflict (project_id) do nothing`,
        [projectId, wrapped.kekId, wrapped.wrapped],
    );
    const stored = await readDataKey(db, kek, projectId);
    if (!stored.ok) {
        return stored;
    }
    return stored.value ? ok(stored.value) : err({ kind: 'project-not-found', projectId });
}

/** Creates the Secret or replaces its value. */
export async function putSecret(
    db: Db,
    kek: KeyEncryptionKey,
    projectId: string,
    input: SecretInput,
): Promise<Result<Secret, SecretStoreError>> {
    if (!SECRET_NAME.test(input.name)) {
        return err({ kind: 'invalid-name', name: input.name });
    }
    const dataKey = await dataKeyFor(db, kek, projectId);
    if (!dataKey.ok) {
        return dataKey;
    }
    // What bounds a Project's Secrets, most of which no definition may name. A soft limit, as the next one.
    const count = await db.query<{ others: string }>('select count(*) as others from secrets where project_id = $1 and name <> $2', [projectId, input.name]);
    if (Number(count.rows[0]?.others ?? 0) >= SECRETS_MAX_PER_PROJECT) {
        return err({ kind: 'too-many', projectId });
    }
    // The values a definition names share one Kubernetes Secret (decision 170): for every Service and Job that
    // names this one, its other named values plus this one, by their plaintext sizes, which the store does not
    // keep. A soft limit: concurrent PUTs can pass it together; Kubernetes' 1 MiB per Secret stays far off.
    const others = await db.query<{ bytes: string }>(
        `select coalesce(max(named.bytes), 0) as bytes
         from (select secret_names from services where project_id = $1 and $2 = any (secret_names)
               union all
               select secret_names from jobs where project_id = $1 and $2 = any (secret_names)
               union all
               select secret_names from functions where project_id = $1 and $2 = any (secret_names)) d
         cross join lateral (
             select coalesce(sum(octet_length(x.ciphertext) - $3), 0) as bytes
             from secrets x where x.project_id = $1 and x.name = any (d.secret_names) and x.name <> $2
         ) named`,
        [projectId, input.name, CIPHERTEXT_OVERHEAD_BYTES],
    );
    const bytes = Number(others.rows[0]?.bytes ?? 0) + Buffer.byteLength(input.value, 'utf8');
    if (bytes > ENVIRONMENT_LIMITS.maxNamedSecretsTotalBytes) {
        return err({ kind: 'too-large', projectId, bytes });
    }
    const ciphertext = encryptSecretValue(dataKey.value, { projectId, name: input.name }, input.value);
    const written = await db.query<{ id: string }>(
        `insert into secrets (project_id, name, ciphertext) values ($1, $2, $3)
         on conflict (project_id, name) do update set ciphertext = excluded.ciphertext, updated_at = now()
         returning id`,
        [projectId, input.name, ciphertext],
    );
    const id = written.rows[0]?.id;
    const result = id === undefined ? undefined : await db.query<SecretRow>(`select ${SECRET_COLUMNS} from secrets s where s.id = $1`, [id]);
    const row = result?.rows[0];
    return row ? ok(toSecret(row)) : err({ kind: 'project-not-found', projectId });
}

/** The Project's Secrets, without values. */
export async function listSecrets(db: Db, projectId: string): Promise<readonly Secret[]> {
    const result = await db.query<SecretRow>(`select ${SECRET_COLUMNS} from secrets s where s.project_id = $1 order by s.name`, [projectId]);
    return result.rows.map(toSecret);
}

/** The lock that naming a Secret in a definition and deleting a Secret both take, held to the end of the transaction; `projectId` is an SQL expression. */
export const environmentLockSql = (projectId: string): string => `pg_advisory_xact_lock(hashtextextended('environment:' || ${projectId}::text, 0))`;

export type DeleteSecretOutcome = { readonly kind: 'deleted' } | { readonly kind: 'not-found' } | { readonly kind: 'in-use'; readonly usedBy: Secret['usedBy'] };

/**
 * Deletes the Secret, unless a Service, Job or Function of the Project names it
 * (decision 170): its containers would start without a value their
 * definition says they read. Under the Project's environment lock
 * (../environment/lock.ts), which a write that names Secrets holds too, so
 * none comes to name this one while it goes.
 */
export async function deleteSecret(pool: pg.Pool, projectId: string, name: string): Promise<DeleteSecretOutcome> {
    const deleted = await inTransaction(
        pool,
        async (client) => {
            await client.query(`select ${environmentLockSql('$1')}`, [projectId]);
            const result = await client.query(
                `delete from secrets where project_id = $1 and name = $2
                   and not exists (select 1 from services where project_id = $1 and $2 = any (secret_names))
                   and not exists (select 1 from jobs where project_id = $1 and $2 = any (secret_names))
                   and not exists (select 1 from functions where project_id = $1 and $2 = any (secret_names))`,
                [projectId, name],
            );
            return result.rowCount === 1;
        },
        () => true,
    );
    if (deleted) {
        return { kind: 'deleted' };
    }
    const left = await pool.query<SecretRow>(`select ${SECRET_COLUMNS} from secrets s where s.project_id = $1 and s.name = $2`, [projectId, name]);
    const row = left.rows[0];
    return row === undefined ? { kind: 'not-found' } : { kind: 'in-use', usedBy: row.used_by };
}

/** Which of the names are no Secret of the Project. */
export async function unknownSecrets(db: Db, projectId: string, names: readonly string[]): Promise<readonly string[]> {
    if (names.length === 0) {
        return [];
    }
    const known = await db.query<{ name: string }>('select name from secrets where project_id = $1 and name = any ($2)', [projectId, [...names]]);
    const have = new Set(known.rows.map((row) => row.name));
    return names.filter((name) => !have.has(name));
}

/** The plaintext bytes of the named Secrets' values together, which share one Kubernetes Secret. */
export async function namedSecretsBytes(db: Db, projectId: string, names: readonly string[]): Promise<number> {
    const total = await db.query<{ bytes: string }>(
        'select coalesce(sum(octet_length(ciphertext) - $3), 0) as bytes from secrets where project_id = $1 and name = any ($2)',
        [projectId, [...names], CIPHERTEXT_OVERHEAD_BYTES],
    );
    return Number(total.rows[0]?.bytes ?? 0);
}

/** Every Secret of the Project, decrypted: name → value. */
export async function readSecretValues(
    db: Db,
    kek: KeyEncryptionKey,
    projectId: string,
): Promise<Result<ReadonlyMap<string, string>, SecretStoreError>> {
    const dataKey = await readDataKey(db, kek, projectId);
    if (!dataKey.ok) {
        return dataKey;
    }
    if (!dataKey.value) {
        return (await projectExists(db, projectId)) ? ok(new Map()) : err({ kind: 'project-not-found', projectId });
    }
    const result = await db.query<{ name: string; ciphertext: Buffer }>(
        'select name, ciphertext from secrets where project_id = $1 order by name',
        [projectId],
    );
    const values = new Map<string, string>();
    for (const row of result.rows) {
        const value = decryptSecretValue(dataKey.value, { projectId, name: row.name }, row.ciphertext);
        if (!value.ok) {
            return err({ kind: 'envelope', projectId, error: value.error });
        }
        values.set(row.name, value.value);
    }
    return ok(values);
}

/**
 * Seals a value of the Project that is not a Secret, such as a Service's
 * registry credentials, with the Project's data key. `name` binds it like a
 * Secret's name; it contains a `/`, so it never equals one.
 */
export async function sealProjectValue(
    db: Db,
    kek: KeyEncryptionKey,
    projectId: string,
    name: string,
    value: string,
): Promise<Result<Buffer, SecretStoreError>> {
    const dataKey = await dataKeyFor(db, kek, projectId);
    return dataKey.ok ? ok(encryptSecretValue(dataKey.value, { projectId, name }, value)) : dataKey;
}

/** Opens what sealProjectValue sealed under the same Project and name. */
export async function openProjectValue(
    db: Db,
    kek: KeyEncryptionKey,
    projectId: string,
    name: string,
    sealed: Buffer,
): Promise<Result<string, SecretStoreError>> {
    const opened = await openProjectBytes(db, kek, projectId, name, sealed);
    return opened.ok ? ok(opened.value.toString('utf8')) : opened;
}

/** As sealProjectValue, for bytes that are no text. */
export async function sealProjectBytes(db: Db, kek: KeyEncryptionKey, projectId: string, name: string, value: Buffer): Promise<Result<Buffer, SecretStoreError>> {
    const dataKey = await dataKeyFor(db, kek, projectId);
    return dataKey.ok ? ok(encryptProjectBytes(dataKey.value, { projectId, name }, value)) : dataKey;
}

/** Opens what sealProjectBytes sealed under the same Project and name. */
export async function openProjectBytes(db: Db, kek: KeyEncryptionKey, projectId: string, name: string, sealed: Buffer): Promise<Result<Buffer, SecretStoreError>> {
    const dataKey = await readDataKey(db, kek, projectId);
    if (!dataKey.ok) {
        return dataKey;
    }
    if (!dataKey.value) {
        return err({ kind: 'project-not-found', projectId });
    }
    const value = decryptProjectBytes(dataKey.value, { projectId, name }, sealed);
    return value.ok ? value : err({ kind: 'envelope', projectId, error: value.error });
}
