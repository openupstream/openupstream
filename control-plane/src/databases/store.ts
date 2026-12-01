/**
 * Databases of one Project as the public API sees them: only live ones.
 * A Database's size, Home site, growth and restore are its Postgres
 * server's (decision 189, ADR-0015); each Database is the only one on its
 * server for now, which has the Database's id and name.
 * Callers check first that the Project is live and the caller's
 * (projects/store.ts). Deleting only marks the row; the cleanup
 * (src/cleanup.ts) removes the Kubernetes objects and, after the retention
 * window, the backups and the row.
 */
import { DEFAULT_POSTGRES_TIER, DEFAULT_POSTGRES_VERSION, type Database, type DatabaseInput, type DatabasePatch, type DatabaseRestore, type PostgresTier, type Site, postgresNameFor } from '@openupstream/sdk';
import type pg from 'pg';
import { ACCOUNT_HELD, UNIQUE_VIOLATION, unlessCodes } from '../db/errors.js';
import { inTransaction } from '../db/transaction.js';
import { type Result, err, ok } from '../result.js';
import type { SourceVersions } from './restore.js';
import { VERSION_COLUMNS, type VersionRow, versionsOf } from './servers.js';

interface DatabaseRow {
    id: string;
    project_id: string;
    name: string;
    home_site: Site;
    memory_mb: number;
    storage_gb: number;
    auto_grow: boolean;
    max_storage_gb: number | null;
    tier: PostgresTier;
    postgres_version: number;
    created_at: Date;
    restore_source_id: string | null;
    restore_target_time: Date | null;
    postgres_name: string | null;
    server_id: string;
}

/** The restore a row records, if any; shared with the operators' rows (rows.ts). */
export const restoreOf = (row: {
    readonly restore_source_id: string | null;
    readonly restore_target_time: Date | null;
}): { restoredFrom?: DatabaseRestore } =>
    row.restore_source_id === null
        ? {}
        : {
              restoredFrom: {
                  databaseId: row.restore_source_id,
                  ...(row.restore_target_time === null ? {} : { targetTime: row.restore_target_time.toISOString() }),
              },
          };

const toDatabase = (row: DatabaseRow): Database => ({
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    homeSite: row.home_site,
    memoryMb: row.memory_mb,
    storageGb: row.storage_gb,
    autoGrow: row.auto_grow,
    maxStorageGb: row.max_storage_gb,
    tier: row.tier,
    postgresVersion: row.postgres_version,
    createdAt: row.created_at.toISOString(),
    ...restoreOf(row),
    ...(row.postgres_name === null ? {} : { postgresName: row.postgres_name }),
    serverId: row.server_id,
});

/** Selects a DatabaseRow from `databases d join postgres_servers s`. */
const COLUMNS =
    'd.id, d.project_id, d.name, s.home_site, s.memory_mb, s.storage_gb, s.auto_grow, s.max_storage_gb, s.tier, s.postgres_version, d.created_at, d.restore_source_id, s.restore_target_time, d.postgres_name, d.server_id';

const FROM = 'databases d join postgres_servers s on s.id = d.server_id';

export async function listDatabases(pool: pg.Pool, projectId: string): Promise<Database[]> {
    const { rows } = await pool.query<DatabaseRow>(
        `select ${COLUMNS} from ${FROM} where d.project_id = $1 and d.deleted_at is null order by d.created_at, d.id`,
        [projectId],
    );
    return rows.map(toDatabase);
}

export async function getDatabase(pool: pg.Pool, projectId: string, id: string): Promise<Database | undefined> {
    const { rows } = await pool.query<DatabaseRow>(
        `select ${COLUMNS} from ${FROM} where d.id = $1 and d.project_id = $2 and d.deleted_at is null`,
        [id, projectId],
    );
    return rows.map(toDatabase)[0];
}

export type CreateDatabaseError =
    | { readonly kind: 'name-taken'; readonly name: string }
    | { readonly kind: 'server-name-taken'; readonly server: string; readonly databases: readonly string[] }
    | { readonly kind: 'held' };

/**
 * `input` is validated by the API; the schema enforces the same rules again.
 * The Database comes with a Postgres server of its own, with its id and
 * name (decision 189), both inserted in one transaction. `app` gives them
 * their id and the sealed password of the `app` user (decision 156) in the
 * same transaction, so the operator never sees the Database without it;
 * without `app`, CloudNativePG generates a password. A restore's source is
 * a Database; its server is what is restored.
 */
export async function createDatabase(
    pool: pg.Pool,
    projectId: string,
    input: DatabaseInput & { readonly homeSite: Site; readonly restoreServerName?: string },
    app?: { readonly id: string; readonly sealedPassword: Buffer },
): Promise<Result<Database, CreateDatabaseError>> {
    // A server keeps its name when the Database it was named after is deleted (decision 189): say so, not that the Database exists.
    const serverName = input.serverName ?? input.name;
    const taken = await pool.query<{ databases: string[] }>(
        `select coalesce(array_agg(d.name order by d.created_at) filter (where d.id is not null), '{}') as databases
         from postgres_servers s left join databases d on d.server_id = s.id and d.deleted_at is null
         where s.project_id = $1 and s.name = $2 and s.deleted_at is null group by s.id`,
        [projectId, serverName],
    );
    if (taken.rows[0] !== undefined) {
        return err({ kind: 'server-name-taken', server: serverName, databases: taken.rows[0].databases });
    }
    const inserted = await unlessCodes<DatabaseRow, CreateDatabaseError>(
        inTransaction(
            pool,
            async (client) => {
                // A new server has the per-Database layout; a restore has its source's, and its source's names.
                const server = await client.query<{ id: string }>(
                    `insert into postgres_servers (id, project_id, name, home_site, memory_mb, storage_gb, restore_source_id, restore_target_time, auto_grow, max_storage_gb,
                                                   layout, initdb_name, cleanup, tier, postgres_version, archive_version, restore_server_name)
                     values (coalesce($1, gen_random_uuid()), $2, $3, $4, $5, $6, (select server_id from databases where id = $7), $8, coalesce($9, true), $10,
                             coalesce((select s.layout from databases d join postgres_servers s on s.id = d.server_id where d.id = $7), 'databases'),
                             case when $7::uuid is null then $11
                                  else (select s.initdb_name from databases d join postgres_servers s on s.id = d.server_id where d.id = $7) end,
                             coalesce((select s.cleanup from databases d join postgres_servers s on s.id = d.server_id where d.id = $7), true),
                             $12, $13, $13, $14)
                     returning id`,
                    [
                        app?.id ?? null,
                        projectId,
                        serverName,
                        input.homeSite,
                        input.memoryMb,
                        input.storageGb,
                        input.restoreFrom?.databaseId ?? null,
                        input.restoreFrom?.targetTime ?? null,
                        input.autoGrow ?? null,
                        input.maxStorageGb ?? null,
                        postgresNameFor(input.name),
                        input.tier ?? DEFAULT_POSTGRES_TIER,
                        // The API settles a restore's: its source's at the target time.
                        input.postgresVersion ?? DEFAULT_POSTGRES_VERSION,
                        input.restoreServerName ?? null,
                    ],
                );
                const serverId = (server.rows[0] as { id: string }).id;
                // A restored Database runs no setup SQL: it has the group roles and the cleanup function (decision 173) if its source had.
                await client.query(
                    // Its server's bootstrap (or the copy it is restored from) runs its setup: set up from the start.
                    `insert into databases (id, project_id, name, server_id, restore_source_id, app_password, group_roles, cleanup, postgres_name, setup_at)
                     values ($1, $2, $3, $1, $4, $5,
                             coalesce((select group_roles from databases where id = $4), true),
                             coalesce((select cleanup from databases where id = $4), true),
                             case when $4::uuid is null then $6 else (select postgres_name from databases where id = $4) end, now())`,
                    [serverId, projectId, input.name, input.restoreFrom?.databaseId ?? null, app?.sealedPassword ?? null, postgresNameFor(input.name)],
                );
                const { rows } = await client.query<DatabaseRow>(`select ${COLUMNS} from ${FROM} where d.id = $1`, [serverId]);
                return rows[0] as DatabaseRow;
            },
            () => true,
        ),
        { [UNIQUE_VIOLATION]: { kind: 'name-taken', name: input.name }, [ACCOUNT_HELD]: { kind: 'held' } },
    );
    return inserted.ok ? ok(toDatabase(inserted.value)) : inserted;
}

export type AddDatabaseError =
    | { readonly kind: 'name-taken'; readonly name: string }
    | { readonly kind: 'held' }
    | { readonly kind: 'no-server' }
    | { readonly kind: 'layout-app'; readonly server: string }
    | { readonly kind: 'postgres-name-taken'; readonly postgresName: string; readonly server: string };

/**
 * A new Database on a live Postgres server of the Project (decision 189,
 * ADR-0015 step 2): its database, owner and groups named after it, made in
 * the running server by the operator, and set up by the control plane
 * (setup.ts) before it is ready. Refused on a server from before (layout
 * `app`), and where a live or deleted Database on the server had the same
 * Postgres name: a restore keeps its source's names, and a deleted one's
 * roles are being removed.
 */
export async function addDatabase(
    pool: pg.Pool,
    projectId: string,
    serverName: string,
    name: string,
    app?: { readonly id: string; readonly sealedPassword: Buffer },
): Promise<Result<Database, AddDatabaseError>> {
    const { rows } = await pool.query<{ id: string; name: string; layout: string; taken: boolean }>(
        `select s.id, s.name, s.layout,
                $3 = any (s.retired_postgres_names)
                or exists (select 1 from databases d where d.server_id = s.id and d.deleted_at is null and d.postgres_name = $3) as taken
         from postgres_servers s where s.project_id = $1 and s.name = $2 and s.deleted_at is null`,
        [projectId, serverName, postgresNameFor(name)],
    );
    const server = rows[0];
    if (server === undefined) {
        return err({ kind: 'no-server' });
    }
    if (server.layout === 'app') {
        return err({ kind: 'layout-app', server: server.name });
    }
    if (server.taken) {
        return err({ kind: 'postgres-name-taken', postgresName: postgresNameFor(name), server: server.name });
    }
    const inserted = await unlessCodes<pg.QueryResult<{ id: string }>, AddDatabaseError>(
        pool.query<{ id: string }>(
            `insert into databases (id, project_id, name, server_id, app_password, postgres_name)
             values (coalesce($1, gen_random_uuid()), $2, $3, $4, $5, $6) returning id`,
            [app?.id ?? null, projectId, name, server.id, app?.sealedPassword ?? null, postgresNameFor(name)],
        ),
        { [UNIQUE_VIOLATION]: { kind: 'name-taken', name }, [ACCOUNT_HELD]: { kind: 'held' } },
    );
    if (!inserted.ok) {
        return inserted;
    }
    const database = await getDatabase(pool, projectId, (inserted.value.rows[0] as { id: string }).id);
    return database === undefined ? err({ kind: 'no-server' }) : ok(database);
}

/**
 * A Database that can be restored from: in the Project, live or deleted.
 * A deleted Database's row stays until its server's backups are deleted
 * (cleanup.ts), so a row means its archive and ObjectStore are still
 * there. What is restored is its server (decision 189), whose deletion is
 * the one that counts.
 */
export interface RestoreSourceRecord {
    readonly id: string;
    readonly serverId: string;
    readonly deletedAt: Date | undefined;
    /** Its server's majors (decision 216), by the server's id. */
    readonly server: SourceVersions;
}

export async function getRestoreSource(pool: pg.Pool, projectId: string, id: string): Promise<RestoreSourceRecord | undefined> {
    const { rows } = await pool.query<{ id: string; server_id: string; deleted_at: Date | null } & VersionRow>(
        `select d.id, d.server_id, coalesce(s.deleted_at, d.deleted_at) as deleted_at, ${VERSION_COLUMNS}
         from databases d join postgres_servers s on s.id = d.server_id where d.id = $1 and d.project_id = $2`,
        [id, projectId],
    );
    return rows.map((row) => ({ id: row.id, serverId: row.server_id, deletedAt: row.deleted_at ?? undefined, server: versionsOf(row.server_id, row) }))[0];
}

const SERVER_PATCH = `memory_mb = coalesce($3, s.memory_mb), storage_gb = coalesce($4, s.storage_gb),
     auto_grow = coalesce($5, s.auto_grow), max_storage_gb = case when $6::boolean then $7::integer else s.max_storage_gb end,
     tier = coalesce($8, s.tier)`;

const patchValues = (patch: DatabasePatch) => [
    patch.memoryMb ?? null,
    patch.storageGb ?? null,
    patch.autoGrow ?? null,
    'maxStorageGb' in patch,
    patch.maxStorageGb ?? null,
    patch.tier ?? null,
];

/**
 * Sets what `patch` has on a live Postgres server; false when there is none.
 * `maxStorageGb: null` removes the limit, a missing key keeps it. The API
 * checks that storage only grows; the operator applies it.
 */
export async function updateServer(pool: pg.Pool, projectId: string, serverId: string, patch: DatabasePatch): Promise<boolean> {
    const { rowCount } = await pool.query(
        `update postgres_servers s set ${SERVER_PATCH} where s.id = $1 and s.project_id = $2 and s.deleted_at is null`,
        [serverId, projectId, ...patchValues(patch)],
    );
    return rowCount === 1;
}

/**
 * Asks for the live server's upgrade from `from` to the newer major `to`
 * (decision 216); false when it is gone or no longer on `from`. The
 * previous major's archive stays restorable until the cleanup deletes it,
 * the retention window after this.
 */
export async function upgradeServer(pool: pg.Pool, projectId: string, serverId: string, from: number, to: number): Promise<boolean> {
    const { rowCount } = await pool.query(
        `update postgres_servers set postgres_version = $4, previous_postgres_version = postgres_version, upgraded_at = now(),
                upgrade_finished_at = null, old_archives_deleted_at = null, failed_upgrade_version = null, failed_upgrade_at = null
         where id = $1 and project_id = $2 and deleted_at is null and postgres_version = $3 and $4 > postgres_version`,
        [serverId, projectId, from, to],
    );
    return rowCount === 1;
}

/** Sets what `patch` has on a live Database's server (updateServer); undefined when there is no such Database. */
export async function updateDatabase(pool: pg.Pool, projectId: string, id: string, patch: DatabasePatch): Promise<Database | undefined> {
    const { rowCount } = await pool.query(
        `update postgres_servers s set ${SERVER_PATCH}
         from databases d
         where d.server_id = s.id and d.id = $1 and d.project_id = $2 and d.deleted_at is null`,
        [id, projectId, ...patchValues(patch)],
    );
    return rowCount === 0 ? undefined : getDatabase(pool, projectId, id);
}

/**
 * Marks the Database deleted, and its server once no live Database is left
 * on it (decision 189: a server is deleted with its last Database); false
 * when there was no such live Database. On a server that lives on, its
 * Postgres name is retired: the operator keeps its roles absent, and the
 * cleanup removes its Kubernetes objects and drops its database.
 */
export async function deleteDatabase(pool: pg.Pool, projectId: string, id: string): Promise<boolean> {
    const { rows } = await pool.query<{ deleted: boolean }>(
        `with deleted as (
             update databases set deleted_at = now() where id = $1 and project_id = $2 and deleted_at is null returning server_id, deleted_at, postgres_name
         ), server as (
             update postgres_servers s set deleted_at = deleted.deleted_at from deleted
             where s.id = deleted.server_id and s.deleted_at is null
               and not exists (select 1 from databases o where o.server_id = s.id and o.id <> $1 and o.deleted_at is null)
         ), retired as (
             update postgres_servers s set retired_postgres_names = array_append(s.retired_postgres_names, deleted.postgres_name) from deleted
             where s.id = deleted.server_id and deleted.postgres_name is not null
               and exists (select 1 from databases o where o.server_id = s.id and o.id <> $1 and o.deleted_at is null)
         )
         select exists (select 1 from deleted) as deleted`,
        [id, projectId],
    );
    return rows[0]?.deleted === true;
}
