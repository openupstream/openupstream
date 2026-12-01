/**
 * Postgres servers of one Project as the public API sees them: only live
 * ones (decision 189, ADR-0015). A server is created with its first
 * Database (store.ts) and deleted with its last; deleting the server
 * deletes all its Databases. The cleanup (src/cleanup.ts) removes the
 * Kubernetes objects and, after the retention window, the backups and the
 * rows.
 */
import type { PostgresServer, PostgresTier, Site } from '@openupstream/sdk';
import { inTransaction } from '../db/transaction.js';
import { ACCOUNT_HELD, UNIQUE_VIOLATION, unlessCodes } from '../db/errors.js';
import { type Result, err, ok } from '../result.js';
import type pg from 'pg';
import type { Archive, SourceVersions } from './restore.js';

interface ServerRow {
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
    failed_upgrade_version: number | null;
    failed_upgrade_at: Date | null;
    created_at: Date;
    databases: { id: string; name: string }[];
}

const toServer = (row: ServerRow): PostgresServer => ({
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
    ...(row.failed_upgrade_version === null || row.failed_upgrade_at === null
        ? {}
        : { failedUpgrade: { postgresVersion: row.failed_upgrade_version, at: row.failed_upgrade_at.toISOString() } }),
    createdAt: row.created_at.toISOString(),
    databases: row.databases,
});

const SELECT = `select s.id, s.project_id, s.name, s.home_site, s.memory_mb, s.storage_gb, s.auto_grow, s.max_storage_gb, s.tier, s.postgres_version, s.failed_upgrade_version, s.failed_upgrade_at, s.created_at,
       coalesce((select json_agg(json_build_object('id', d.id, 'name', d.name) order by d.created_at, d.id)
                 from databases d where d.server_id = s.id and d.deleted_at is null), '[]'::json) as databases
from postgres_servers s`;

export async function listServers(pool: pg.Pool, projectId: string): Promise<PostgresServer[]> {
    const { rows } = await pool.query<ServerRow>(`${SELECT} where s.project_id = $1 and s.deleted_at is null order by s.created_at, s.id`, [projectId]);
    return rows.map(toServer);
}

export async function getServer(pool: pg.Pool, projectId: string, id: string): Promise<PostgresServer | undefined> {
    const { rows } = await pool.query<ServerRow>(`${SELECT} where s.id = $1 and s.project_id = $2 and s.deleted_at is null`, [id, projectId]);
    return rows.map(toServer)[0];
}

/**
 * The name of each live Database's database in Postgres (`postgres_name`;
 * null: `app`, before decision 189), by the Database's id, for the
 * per-Database sizes of the usage (decision 206).
 */
export async function postgresNames(pool: pg.Pool, projectId: string): Promise<Map<string, string | null>> {
    const { rows } = await pool.query<{ id: string; postgres_name: string | null }>(
        'select id, postgres_name from databases where project_id = $1 and server_id is not null and deleted_at is null',
        [projectId],
    );
    return new Map(rows.map((row) => [row.id, row.postgres_name]));
}

/** Marks the server and every Database on it deleted, in one statement; false when there was no such live server. */
export async function deleteServer(pool: pg.Pool, projectId: string, id: string): Promise<boolean> {
    const { rowCount } = await pool.query(
        `with server as (
             update postgres_servers set deleted_at = now() where id = $1 and project_id = $2 and deleted_at is null returning id, deleted_at
         ), databases as (
             update databases d set deleted_at = server.deleted_at from server where d.server_id = server.id and d.deleted_at is null
         )
         select id from server`,
        [id, projectId],
    );
    return rowCount === 1;
}

/** A server that can be restored from: in the Project, live or deleted (its row stays until its backups go). */
export interface RestoreSourceServer extends SourceVersions {
    readonly id: string;
    readonly name: string;
    readonly homeSite: Site;
    readonly memoryMb: number;
    readonly storageGb: number;
    readonly tier: PostgresTier;
    readonly deletedAt: Date | undefined;
}

/** A server's majors as its archives need them (decision 216), from `postgres_servers s`. */
export const VERSION_COLUMNS = `s.postgres_version, s.archive_version, s.upgraded_at,
       case when s.old_archives_deleted_at is null then s.previous_postgres_version end as previous_postgres_version`;

export interface VersionRow {
    postgres_version: number;
    archive_version: number;
    upgraded_at: Date | null;
    previous_postgres_version: number | null;
}

export const versionsOf = (id: string, row: VersionRow): SourceVersions => ({
    id,
    postgresVersion: row.postgres_version,
    archiveVersion: row.archive_version,
    previousPostgresVersion: row.previous_postgres_version ?? undefined,
    upgradedAt: row.upgraded_at ?? undefined,
});

export async function getRestoreSourceServer(pool: pg.Pool, projectId: string, id: string): Promise<RestoreSourceServer | undefined> {
    const { rows } = await pool.query<{ id: string; name: string; home_site: Site; memory_mb: number; storage_gb: number; tier: PostgresTier; deleted_at: Date | null } & VersionRow>(
        `select s.id, s.name, s.home_site, s.memory_mb, s.storage_gb, s.tier, s.deleted_at, ${VERSION_COLUMNS}
         from postgres_servers s where s.id = $1 and s.project_id = $2`,
        [id, projectId],
    );
    return rows.map((row) => ({
        ...versionsOf(row.id, row),
        name: row.name,
        homeSite: row.home_site,
        memoryMb: row.memory_mb,
        storageGb: row.storage_gb,
        tier: row.tier,
        deletedAt: row.deleted_at ?? undefined,
    }))[0];
}

/** A Database of a server as it was at a time: created by then, not deleted by then. */
export interface SourceDatabase {
    readonly id: string;
    readonly name: string;
    readonly postgresName: string | null;
}

/** The Databases the server held at `at` (now when undefined), oldest first: what a restore of it brings back. */
export async function databasesAt(pool: pg.Pool, serverId: string, at: Date | undefined): Promise<SourceDatabase[]> {
    const { rows } = await pool.query<{ id: string; name: string; postgres_name: string | null }>(
        `select id, name, postgres_name from databases
         where server_id = $1 and created_at <= coalesce($2::timestamptz, now()) and (deleted_at is null or deleted_at > coalesce($2::timestamptz, now()))
         order by created_at, id`,
        [serverId, at ?? null],
    );
    return rows.map((row) => ({ id: row.id, name: row.name, postgresName: row.postgres_name }));
}

export interface ServerRestoreInput {
    readonly name: string;
    readonly source: string;
    readonly targetTime?: string;
    readonly homeSite: Site;
    readonly memoryMb: number;
    readonly storageGb: number;
    readonly autoGrow?: boolean;
    readonly maxStorageGb?: number | null;
    readonly tier: PostgresTier;
    /** The source's archive holding the target time (archiveAt): the copy runs its major. */
    readonly archive: Archive;
}

export type ServerRestoreError = { readonly kind: 'name-taken'; readonly name: string } | { readonly kind: 'held' };

/**
 * A new server as a copy of `input.source` at its target time (decision
 * 189, ADR-0015 section 5): the source's layout, bootstrap name and
 * retired names, and a new Database for each it held then, named
 * `<its name>-<the new server's name>`, with the source's Postgres name
 * (its roles and grants inside are the source's) and a new owner password
 * (`copies`, by the source Database's id), set up already. The first copy
 * gets the server's id, which `oup_admin`'s password is kept under.
 */
export async function restoreServer(
    pool: pg.Pool,
    projectId: string,
    input: ServerRestoreInput,
    copies: readonly { readonly source: SourceDatabase; readonly id: string; readonly sealedPassword: Buffer | undefined }[],
): Promise<Result<PostgresServer, ServerRestoreError>> {
    const first = copies[0];
    if (first === undefined) {
        return err({ kind: 'name-taken', name: input.name });
    }
    const made = await unlessCodes<void, ServerRestoreError>(
        inTransaction(
            pool,
            async (client) => {
                await client.query(
                    `insert into postgres_servers (id, project_id, name, home_site, memory_mb, storage_gb, auto_grow, max_storage_gb,
                                                   restore_source_id, restore_target_time, layout, initdb_name, cleanup, retired_postgres_names, tier,
                                                   postgres_version, archive_version, restore_server_name)
                     select $1, $2, $3, $4, $5, $6, coalesce($7, true), $8, s.id, $10, s.layout, s.initdb_name, s.cleanup,
                            -- A Database deleted after the target time is in the copy, alive: its name is not retired there.
                            array(select unnest(s.retired_postgres_names) except select unnest($11::text[])),
                            $12, $13, $13, $14
                     from postgres_servers s where s.id = $9`,
                    [
                        first.id,
                        projectId,
                        input.name,
                        input.homeSite,
                        input.memoryMb,
                        input.storageGb,
                        input.autoGrow ?? null,
                        input.maxStorageGb ?? null,
                        input.source,
                        input.targetTime ?? null,
                        copies.flatMap((copy) => (copy.source.postgresName === null ? [] : [copy.source.postgresName])),
                        input.tier,
                        input.archive.version,
                        input.archive.serverName,
                    ],
                );
                for (const copy of copies) {
                    await client.query(
                        // Each its own time, in the source's order, as Databases are listed by it.
                        `insert into databases (id, project_id, name, server_id, restore_source_id, app_password, postgres_name, group_roles, cleanup, setup_at, created_at)
                         select $1, $2, $3, $4, d.id, $5, d.postgres_name, d.group_roles, d.cleanup, now(), clock_timestamp() from databases d where d.id = $6`,
                        [copy.id, projectId, `${copy.source.name}-${input.name}`, first.id, copy.sealedPassword ?? null, copy.source.id],
                    );
                }
            },
            () => true,
        ),
        { [UNIQUE_VIOLATION]: { kind: 'name-taken', name: input.name }, [ACCOUNT_HELD]: { kind: 'held' } },
    );
    if (!made.ok) {
        return made;
    }
    const server = await getServer(pool, projectId, first.id);
    return server === undefined ? err({ kind: 'name-taken', name: input.name }) : ok(server);
}
