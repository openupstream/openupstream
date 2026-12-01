/**
 * Functions of one Project and their components (ARCHITECTURE.md,
 * "Functions"; decisions 159 and 216; docs/adr/0010-functions.md), and
 * every Function as the Functions operator gets it. Callers check first
 * that the Project is live and the caller's (projects/store.ts).
 *
 * A component is stored in the control plane's Database, per Project, by
 * its digest; a Function names one by digest. A Function's origins are
 * Buckets and Services of its Project, kept by foreign key, so neither can
 * be deleted while named. A Bucket named as an origin is served by
 * Garage's website endpoint, as a routed one is: the website is set here,
 * in the transaction that names it, since only the control plane holds
 * Garage's admin token.
 */
import { createHash } from 'node:crypto';
import { type FunctionComponent, type FunctionOrigin, type FunctionResource, type FunctionRow, type FunctionRowOrigin, functionEnvSecret } from '@openupstream/sdk';
import type pg from 'pg';
import { ACCOUNT_HELD, FOREIGN_KEY_VIOLATION, UNIQUE_VIOLATION, unlessCodes } from '../db/errors.js';
import { inTransaction } from '../db/transaction.js';
import type { ObjectStorage } from '../garage.js';
import { type Result, err, ok } from '../result.js';
import { unserveIfUnused } from '../routes/store.js';

type Db = pg.Pool | pg.PoolClient;

/** The first 8 bytes of a WebAssembly component (the component model's layer 1) and of a core module. */
const COMPONENT_PREAMBLE = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00]);
const CORE_MODULE_PREAMBLE = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

/** What the bytes are by their preamble: only a component can be a Function. */
export const wasmKind = (bytes: Uint8Array): 'component' | 'core-module' | 'other' => {
    const head = Buffer.from(bytes.subarray(0, 8));
    return head.equals(COMPONENT_PREAMBLE) ? 'component' : head.equals(CORE_MODULE_PREAMBLE) ? 'core-module' : 'other';
};

/** `sha256:` and the hex SHA-256 of the bytes. */
export const componentDigest = (bytes: Uint8Array): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

export type StoreComponentError = { readonly kind: 'held' } | { readonly kind: 'project-deleted' };

/** Stores the component under its digest; the same bytes again find the row there. */
export async function storeComponent(pool: pg.Pool, projectId: string, bytes: Buffer): Promise<Result<FunctionComponent, StoreComponentError>> {
    const digest = componentDigest(bytes);
    const stored = await unlessCodes<pg.QueryResult, StoreComponentError>(
        pool.query(
            `insert into function_components (project_id, digest, bytes, size_bytes) values ($1, $2, $3, $4)
             on conflict (project_id, digest) do nothing`,
            [projectId, digest, bytes, bytes.length],
        ),
        { [ACCOUNT_HELD]: { kind: 'held' }, [FOREIGN_KEY_VIOLATION]: { kind: 'project-deleted' } },
    );
    return stored.ok ? ok({ digest, sizeBytes: bytes.length }) : stored;
}

/** A component's bytes; undefined when the Project has none of that digest. */
export async function readComponent(pool: pg.Pool, projectId: string, digest: string): Promise<Buffer | undefined> {
    const { rows } = await pool.query<{ bytes: Buffer }>('select bytes from function_components where project_id = $1 and digest = $2', [projectId, digest]);
    return rows[0]?.bytes;
}

/**
 * Deletes the components no Function names that were uploaded longer ago
 * than `olderThan` (a Postgres interval): one uploaded for a Function that
 * was never created, or that a Function no longer runs. The foreign key
 * refuses the delete of one a Function names meanwhile.
 */
export async function purgeUnusedComponents(pool: pg.Pool, olderThan = '24 hours'): Promise<number> {
    const { rowCount } = await pool.query(
        `delete from function_components c
         where c.created_at < now() - $1::interval
           and not exists (select 1 from functions f where f.project_id = c.project_id and f.component_digest = c.digest)`,
        [olderThan],
    );
    return rowCount ?? 0;
}

interface Row {
    id: string;
    project_id: string;
    name: string;
    component_digest: string;
    size_bytes: number;
    memory_mb: number;
    cpu_ms: number;
    timeout_ms: number;
    concurrency: number;
    secret_names: string[];
    variables: Record<string, string>;
    origins: FunctionOrigin[];
    created_at: Date;
    updated_at: Date;
}

/** The columns toFunction reads, of `functions f` joined with `function_components c`. */
const COLUMNS = `f.id, f.project_id, f.name, f.component_digest, c.size_bytes, f.memory_mb, f.cpu_ms, f.timeout_ms, f.concurrency, f.secret_names, f.variables,
    coalesce(
        (select json_agg(json_build_object('name', o.name, 'kind', case when o.bucket_id is null then 'service' else 'bucket' end,
                                           'id', coalesce(o.bucket_id, o.service_id)) order by o.name)
         from function_origins o where o.function_id = f.id),
        '[]'::json
    ) as origins, f.created_at, f.updated_at`;
const FROM = 'functions f join function_components c on c.project_id = f.project_id and c.digest = f.component_digest';

const toFunction = (row: Row): FunctionResource => ({
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    component: row.component_digest,
    sizeBytes: row.size_bytes,
    memoryMb: row.memory_mb,
    cpuMs: row.cpu_ms,
    timeoutMs: row.timeout_ms,
    concurrency: row.concurrency,
    origins: row.origins,
    secrets: row.secret_names,
    variables: row.variables,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
});

export async function listFunctions(pool: pg.Pool, projectId: string): Promise<FunctionResource[]> {
    const { rows } = await pool.query<Row>(`select ${COLUMNS} from ${FROM} where f.project_id = $1 order by f.created_at, f.id`, [projectId]);
    return rows.map(toFunction);
}

export async function getFunction(db: Db, projectId: string, id: string): Promise<FunctionResource | undefined> {
    const { rows } = await db.query<Row>(`select ${COLUMNS} from ${FROM} where f.id = $1 and f.project_id = $2`, [id, projectId]);
    return rows.map(toFunction)[0];
}

/** The names of the Project's Functions that name the Bucket or Service as an origin. */
export async function functionsNaming(db: Db, origin: { readonly bucketId: string } | { readonly serviceId: string }): Promise<string[]> {
    const { rows } = await db.query<{ name: string }>(
        `select distinct f.name from function_origins o join functions f on f.id = o.function_id
         where ${'bucketId' in origin ? 'o.bucket_id' : 'o.service_id'} = $1 order by f.name`,
        ['bucketId' in origin ? origin.bucketId : origin.serviceId],
    );
    return rows.map((row) => row.name);
}

/** An origin found by its name, with what naming it needs. */
type FoundOrigin =
    | { readonly name: string; readonly kind: 'bucket'; readonly id: string; readonly garageBucketId: string; readonly routed: boolean }
    | { readonly name: string; readonly kind: 'service'; readonly id: string; readonly port: number | null };

export type OriginError =
    | { readonly kind: 'origin-unknown'; readonly names: readonly string[] }
    | { readonly kind: 'origin-ambiguous'; readonly name: string }
    | { readonly kind: 'origin-without-port'; readonly name: string };

/**
 * The Project's live Buckets and its Services of these names, share-locked
 * until the caller's transaction ends, so none can be deleted, nor a
 * Service lose its port, under the Function that names it. A Service
 * without a port serves no HTTP; a name both a Bucket and a Service have
 * says neither.
 */
async function findOrigins(client: pg.PoolClient, projectId: string, names: readonly string[]): Promise<Result<readonly FoundOrigin[], OriginError>> {
    if (names.length === 0) {
        return ok([]);
    }
    const buckets = await client.query<{ id: string; name: string; garage_bucket_id: string; routed: boolean }>(
        `select b.id, b.name, b.garage_bucket_id, exists (select 1 from routes r where r.bucket_id = b.id) as routed
         from buckets b where b.project_id = $1 and b.deleted_at is null and b.name = any ($2) order by b.id for share of b`,
        [projectId, [...names]],
    );
    const services = await client.query<{ id: string; name: string; port: number | null }>(
        'select id, name, port from services where project_id = $1 and name = any ($2) order by id for share',
        [projectId, [...names]],
    );
    const found: FoundOrigin[] = [
        ...buckets.rows.map((row) => ({ name: row.name, kind: 'bucket' as const, id: row.id, garageBucketId: row.garage_bucket_id, routed: row.routed })),
        ...services.rows.map((row) => ({ name: row.name, kind: 'service' as const, id: row.id, port: row.port })),
    ];
    const unknown = names.filter((name) => !found.some((origin) => origin.name === name));
    if (unknown.length > 0) {
        return err({ kind: 'origin-unknown', names: unknown });
    }
    const ambiguous = names.find((name) => found.filter((origin) => origin.name === name).length > 1);
    if (ambiguous !== undefined) {
        return err({ kind: 'origin-ambiguous', name: ambiguous });
    }
    const portless = found.find((origin) => origin.kind === 'service' && origin.port === null);
    if (portless !== undefined) {
        return err({ kind: 'origin-without-port', name: portless.name });
    }
    return ok(names.flatMap((name) => found.filter((origin) => origin.name === name)));
}

/** Writes the Function's origins, after any it had were deleted. */
const insertOrigins = (client: pg.PoolClient, functionId: string, projectId: string, origins: readonly FoundOrigin[]) =>
    origins.length === 0
        ? Promise.resolve()
        : client.query(
              `insert into function_origins (function_id, project_id, name, bucket_id, service_id)
               select $1, $2, o.name, o.bucket_id, o.service_id from unnest($3::text[], $4::uuid[], $5::uuid[]) as o(name, bucket_id, service_id)`,
              [
                  functionId,
                  projectId,
                  origins.map((origin) => origin.name),
                  origins.map((origin) => (origin.kind === 'bucket' ? origin.id : null)),
                  origins.map((origin) => (origin.kind === 'service' ? origin.id : null)),
              ],
          );

/**
 * Serves the Buckets among the origins with Garage's website endpoint,
 * where a Function reaches them. One a Route serves already keeps its
 * settings (its SPA fallback); setting it again for another Function is
 * harmless. Garage's error, if any.
 */
async function serveOrigins(storage: ObjectStorage, origins: readonly FoundOrigin[]): Promise<string | undefined> {
    for (const origin of origins) {
        if (origin.kind === 'bucket' && !origin.routed) {
            const website = await storage.setWebsite(origin.garageBucketId, { spaFallback: false });
            if (!website.ok) {
                return website.error;
            }
        }
    }
    return undefined;
}

/** A Function as it is written; the API has checked each value. */
export interface FunctionRecord {
    readonly name: string;
    readonly component: string;
    readonly memoryMb: number;
    readonly cpuMs: number;
    readonly timeoutMs: number;
    readonly concurrency: number;
    readonly origins: readonly string[];
    readonly secrets: readonly string[];
    readonly variables: Readonly<Record<string, string>>;
}

export type CreateFunctionError =
    | OriginError
    | { readonly kind: 'name-taken'; readonly name: string }
    | { readonly kind: 'component-unknown'; readonly digest: string }
    | { readonly kind: 'held' }
    | { readonly kind: 'project-deleted' }
    | { readonly kind: 'unavailable'; readonly reason: string };

/** The component's row, key-share-locked, so the cleanup cannot delete it under the new Function. */
const lockComponent = async (client: pg.PoolClient, projectId: string, digest: string): Promise<boolean> =>
    (await client.query('select 1 from function_components where project_id = $1 and digest = $2 for key share', [projectId, digest])).rowCount === 1;

/**
 * Inserts the Function with its origins and serves its origin Buckets as
 * websites, in one transaction: if Garage cannot be reached, there is no
 * Function.
 */
export async function createFunction(
    pool: pg.Pool,
    storage: ObjectStorage,
    projectId: string,
    record: FunctionRecord,
): Promise<Result<FunctionResource, CreateFunctionError>> {
    return inTransaction(
        pool,
        async (client): Promise<Result<FunctionResource, CreateFunctionError>> => {
            if (!(await lockComponent(client, projectId, record.component))) {
                return err({ kind: 'component-unknown', digest: record.component });
            }
            const origins = await findOrigins(client, projectId, record.origins);
            if (!origins.ok) {
                return origins;
            }
            const inserted = await unlessCodes<pg.QueryResult<{ id: string }>, CreateFunctionError>(
                client.query<{ id: string }>(
                    `insert into functions (project_id, name, component_digest, memory_mb, cpu_ms, timeout_ms, concurrency, secret_names, variables)
                     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
                    [
                        projectId,
                        record.name,
                        record.component,
                        record.memoryMb,
                        record.cpuMs,
                        record.timeoutMs,
                        record.concurrency,
                        [...record.secrets],
                        JSON.stringify(record.variables),
                    ],
                ),
                {
                    [UNIQUE_VIOLATION]: { kind: 'name-taken', name: record.name },
                    [ACCOUNT_HELD]: { kind: 'held' },
                    // The component is locked, so only the deleted Project's trigger raises it.
                    [FOREIGN_KEY_VIOLATION]: { kind: 'project-deleted' },
                },
            );
            if (!inserted.ok) {
                return inserted;
            }
            // An insert … returning always returns its row.
            const id = (inserted.value.rows[0] as { id: string }).id;
            await insertOrigins(client, id, projectId, origins.value);
            const websiteError = await serveOrigins(storage, origins.value);
            if (websiteError !== undefined) {
                return err({ kind: 'unavailable', reason: websiteError });
            }
            const created = await getFunction(client, projectId, id);
            return created === undefined ? err({ kind: 'project-deleted' }) : ok(created);
        },
        (result) => result.ok,
    );
}

/** The fields a change writes; undefined leaves one as it is. Each list or map replaces the whole one. */
export type FunctionChanges = { readonly [K in Exclude<keyof FunctionRecord, 'name'>]?: FunctionRecord[K] | undefined };

export type UpdateFunctionError = OriginError | { readonly kind: 'not-found' } | { readonly kind: 'component-unknown'; readonly digest: string } | { readonly kind: 'unavailable'; readonly reason: string };

const COLUMN_OF = {
    component: 'component_digest',
    memoryMb: 'memory_mb',
    cpuMs: 'cpu_ms',
    timeoutMs: 'timeout_ms',
    concurrency: 'concurrency',
    secrets: 'secret_names',
    variables: 'variables',
} as const;

type ColumnChange = keyof typeof COLUMN_OF;

const columnValue = (changes: FunctionChanges, key: ColumnChange): unknown =>
    key === 'variables' ? JSON.stringify(changes.variables) : key === 'secrets' ? [...(changes.secrets ?? [])] : changes[key];

/** The changed Function and Garage's errors from no longer serving origin Buckets it dropped, which do not undo the change. */
export interface UpdatedFunction {
    readonly value: FunctionResource;
    readonly websiteErrors: readonly string[];
}

/**
 * Changes the Function. New origins replace the old ones: the Buckets it
 * names now are served as websites before the change commits, and those it
 * dropped stop being served when nothing else uses them (unserveIfUnused).
 */
export async function updateFunction(
    pool: pg.Pool,
    storage: ObjectStorage,
    projectId: string,
    id: string,
    changes: FunctionChanges,
): Promise<Result<UpdatedFunction, UpdateFunctionError>> {
    return inTransaction(
        pool,
        async (client): Promise<Result<UpdatedFunction, UpdateFunctionError>> => {
            const locked = await client.query('select 1 from functions where id = $1 and project_id = $2 for update', [id, projectId]);
            if (locked.rowCount !== 1) {
                return err({ kind: 'not-found' });
            }
            if (changes.component !== undefined && !(await lockComponent(client, projectId, changes.component))) {
                return err({ kind: 'component-unknown', digest: changes.component });
            }
            const origins = changes.origins === undefined ? ok(undefined) : await findOrigins(client, projectId, changes.origins);
            if (!origins.ok) {
                return origins;
            }
            const entries = (Object.keys(COLUMN_OF) as ColumnChange[]).filter((key) => changes[key] !== undefined);
            await client.query(
                `update functions set ${[...entries.map((key, i) => `${COLUMN_OF[key]} = $${i + 3}`), 'updated_at = now()'].join(', ')} where id = $1 and project_id = $2`,
                [id, projectId, ...entries.map((key) => columnValue(changes, key))],
            );
            if (changes.secrets?.length === 0) {
                // It names no Secret any more: its Kubernetes Secret goes (decision 170).
                await client.query('insert into env_secret_removals (project_id, name) values ($1, $2) on conflict do nothing', [projectId, functionEnvSecret({ id })]);
            }
            const dropped = origins.value === undefined ? [] : await replaceOrigins(client, id, projectId, origins.value);
            if (origins.value !== undefined) {
                const websiteError = await serveOrigins(storage, origins.value);
                if (websiteError !== undefined) {
                    return err({ kind: 'unavailable', reason: websiteError });
                }
            }
            const websiteErrors = await unserveAll(client, storage, dropped);
            const updated = await getFunction(client, projectId, id);
            return updated === undefined ? err({ kind: 'not-found' }) : ok({ value: updated, websiteErrors });
        },
        (result) => result.ok,
    );
}

/** Replaces the Function's origins; the Buckets it named before and names no more. */
async function replaceOrigins(client: pg.PoolClient, id: string, projectId: string, origins: readonly FoundOrigin[]): Promise<string[]> {
    const before = await client.query<{ bucket_id: string | null }>('delete from function_origins where function_id = $1 returning bucket_id', [id]);
    await insertOrigins(client, id, projectId, origins);
    const kept = new Set(origins.flatMap((origin) => (origin.kind === 'bucket' ? [origin.id] : [])));
    return before.rows.flatMap((row) => (row.bucket_id === null || kept.has(row.bucket_id) ? [] : [row.bucket_id]));
}

/** Stops serving each Bucket nothing uses any more, one at a time in a fixed order, as deleteDomain does; Garage's errors. */
async function unserveAll(client: pg.PoolClient, storage: ObjectStorage, bucketIds: readonly string[]): Promise<string[]> {
    const errors: string[] = [];
    for (const bucketId of [...new Set(bucketIds)].sort()) {
        const error = await unserveIfUnused(client, storage, bucketId);
        if (error !== undefined) {
            errors.push(error);
        }
    }
    return errors;
}

export type DeleteFunctionOutcome =
    | { readonly kind: 'not-found' }
    | { readonly kind: 'routed' }
    | { readonly kind: 'deleted'; readonly websiteErrors: readonly string[] };

/**
 * Deletes the Function, unless a Route still targets it, with its origins
 * and its Kubernetes Secret (queued in the same transaction); its origin
 * Buckets stop being served when nothing else uses them. The row is locked
 * first, and Routes are checked after that: creating a Route holds a share
 * lock on it, so a Route committed while this waited is seen.
 */
export async function deleteFunction(pool: pg.Pool, storage: ObjectStorage, projectId: string, id: string): Promise<DeleteFunctionOutcome> {
    return inTransaction(
        pool,
        async (client): Promise<DeleteFunctionOutcome> => {
            const locked = await client.query('select 1 from functions where id = $1 and project_id = $2 for update', [id, projectId]);
            if (locked.rowCount !== 1) {
                return { kind: 'not-found' };
            }
            const routed = await client.query('select 1 from routes where function_id = $1 limit 1', [id]);
            if (routed.rowCount !== 0) {
                return { kind: 'routed' };
            }
            const buckets = await client.query<{ bucket_id: string }>('select bucket_id from function_origins where function_id = $1 and bucket_id is not null', [id]);
            await client.query(
                `with gone as (delete from functions where id = $1 returning project_id)
                 insert into env_secret_removals (project_id, name) select project_id, $2 from gone on conflict do nothing`,
                [id, functionEnvSecret({ id })],
            );
            return { kind: 'deleted', websiteErrors: await unserveAll(client, storage, buckets.rows.map((row) => row.bucket_id)) };
        },
        (outcome) => outcome.kind === 'deleted',
    );
}

interface OperatorRow {
    id: string;
    project_id: string;
    component_digest: string;
    memory_mb: number;
    cpu_ms: number;
    timeout_ms: number;
    concurrency: number;
    secret_names: string[];
    variables: Record<string, string>;
    env_version: string;
    origins: FunctionRowOrigin[];
}

/**
 * Every Function of a live Project, as the Functions operator needs it, in
 * a stable order: its origins with what addresses them as the Routes
 * operator does (a Bucket's name for the `Host` header at Garage's website
 * endpoint, a Service's port), and the version of its named Secrets that
 * is in its Kubernetes Secret (secrets/render.ts), empty before the first
 * write.
 */
export async function listFunctionRows(pool: pg.Pool): Promise<FunctionRow[]> {
    const { rows } = await pool.query<OperatorRow>(
        `select f.id, f.project_id, f.component_digest, f.memory_mb, f.cpu_ms, f.timeout_ms, f.concurrency, f.secret_names, f.variables,
                coalesce(f.env_version, '') as env_version,
                coalesce(
                    (select json_agg(
                                case when o.bucket_id is not null
                                     then json_build_object('name', o.name, 'kind', 'bucket', 'bucketId', b.id, 'bucketName', b.name)
                                     else json_build_object('name', o.name, 'kind', 'service', 'serviceId', s.id, 'port', s.port) end
                                order by o.name)
                     from function_origins o
                     left join buckets b on b.id = o.bucket_id
                     left join services s on s.id = o.service_id
                     where o.function_id = f.id),
                    '[]'::json
                ) as origins
         from functions f join projects p on p.id = f.project_id
         where p.deleted_at is null
         order by f.project_id, f.created_at, f.id`,
    );
    return rows.map((row) => ({
        id: row.id,
        projectId: row.project_id,
        componentDigest: row.component_digest,
        memoryMb: row.memory_mb,
        cpuMs: row.cpu_ms,
        timeoutMs: row.timeout_ms,
        concurrency: row.concurrency,
        secrets: row.secret_names,
        variables: row.variables,
        envVersion: row.env_version,
        origins: row.origins,
    }));
}
