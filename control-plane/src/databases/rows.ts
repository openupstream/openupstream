/**
 * Databases with their Projects, as the operators need them (the internal
 * API's `GET /internal/v1/databases`), with the callers' own roles in each
 * and, for a Project that has any, its tunnel host (decision 126).
 */
import { type DatabaseRow, type PostgresTier, type Site, tunnelHostname } from '@openupstream/sdk';
import type pg from 'pg';
import { definitionRolesByDatabase } from './definition-roles.js';
import { rolesByDatabase } from './roles.js';
import { restoreOf } from './store.js';

interface Row {
    project_id: string;
    account_id: string;
    project_name: string;
    project_created_at: Date;
    database_id: string;
    database_name: string;
    home_site: Site;
    memory_mb: number;
    storage_gb: number;
    auto_grow: boolean;
    max_storage_gb: number | null;
    tier: PostgresTier;
    postgres_version: number;
    archive_version: number;
    archive_cluster_id: string | null;
    restore_server_name: string | null;
    database_created_at: Date;
    app_credentials: boolean;
    cleanup: boolean;
    restore_source_id: string | null;
    restore_target_time: Date | null;
    restore_finished_at: Date | null;
    postgres_name: string | null;
    server_id: string;
    server_name: string;
    layout: 'app' | 'databases';
    initdb_name: string | null;
    retired_postgres_names: string[];
    set_up: boolean;
    server_restore_source_id: string | null;
    server_restore_target_time: Date | null;
    server_restore_finished_at: Date | null;
}

/**
 * Every Database that is not deleted, oldest first, so the order is stable
 * between calls. Without `customerDomain` no row names a tunnel host.
 */
export async function listDatabaseRows(pool: pg.Pool, customerDomain?: string): Promise<DatabaseRow[]> {
    const roles = await rolesByDatabase(pool);
    const definitionRoles = await definitionRolesByDatabase(pool);
    const { rows } = await pool.query<Row>(`
        select p.id as project_id, p.account_id, p.name as project_name, p.created_at as project_created_at,
               d.id as database_id, d.name as database_name, s.home_site, s.memory_mb, s.storage_gb, s.auto_grow, s.max_storage_gb, s.tier, s.postgres_version, s.archive_version, s.archive_cluster_id, s.restore_server_name,
               d.created_at as database_created_at, d.restore_source_id, s.restore_target_time, s.restore_finished_at,
               d.postgres_name, d.server_id, s.name as server_name, s.layout, s.initdb_name, s.retired_postgres_names,
               d.setup_at is not null as set_up, d.app_password is not null as app_credentials,
               s.restore_source_id as server_restore_source_id, s.restore_target_time as server_restore_target_time,
               s.restore_finished_at as server_restore_finished_at,
               d.cleanup and s.cleanup and s.admin_password is not null as cleanup
        from databases d
        join postgres_servers s on s.id = d.server_id
        join projects p on p.id = d.project_id
        where d.deleted_at is null
        order by d.created_at, d.id`);
    const withRoles = new Set(rows.filter((row) => roles.has(row.database_id)).map((row) => row.project_id));
    return rows.map((row) => {
        const callerRoles = roles.get(row.database_id);
        const ofDefinitions = definitionRoles.get(row.database_id);
        const databaseRoles = callerRoles === undefined && ofDefinitions === undefined ? undefined : [...(callerRoles ?? []), ...(ofDefinitions ?? [])];
        return {
            project: {
                id: row.project_id,
                accountId: row.account_id,
                name: row.project_name,
                createdAt: row.project_created_at.toISOString(),
            },
            database: {
                id: row.database_id,
                projectId: row.project_id,
                name: row.database_name,
                homeSite: row.home_site,
                memoryMb: row.memory_mb,
                storageGb: row.storage_gb,
                autoGrow: row.auto_grow,
                maxStorageGb: row.max_storage_gb,
                tier: row.tier,
                postgresVersion: row.postgres_version,
                createdAt: row.database_created_at.toISOString(),
                ...restoreOf(row),
                ...(row.postgres_name === null ? {} : { postgresName: row.postgres_name }),
                serverId: row.server_id,
            },
            ...(row.restore_source_id !== null && row.restore_finished_at === null ? { restoring: true } : {}),
            ...(databaseRoles === undefined ? {} : { roles: databaseRoles }),
            ...(row.app_credentials ? { appCredentials: true } : {}),
            // The Database has the cleanup function and `oup_admin` its password (decision 173).
            ...(row.cleanup ? { cleanup: true } : {}),
            ...(customerDomain !== undefined && withRoles.has(row.project_id) ? { tunnelHostname: tunnelHostname(row.project_id, customerDomain) } : {}),
            server: {
                id: row.server_id,
                name: row.server_name,
                layout: row.layout,
                tier: row.tier,
                archiveVersion: row.archive_version,
                ...(row.archive_cluster_id === null ? {} : { archiveClusterId: row.archive_cluster_id }),
                ...(row.initdb_name === null ? {} : { initdbName: row.initdb_name }),
                retiredPostgresNames: row.retired_postgres_names,
                ...(row.server_restore_source_id !== null && row.server_restore_finished_at === null
                    ? {
                          restoringFrom: {
                              serverId: row.server_restore_source_id,
                              ...(row.server_restore_target_time === null ? {} : { targetTime: row.server_restore_target_time.toISOString() }),
                              ...(row.restore_server_name === null ? {} : { serverName: row.restore_server_name }),
                          },
                      }
                    : {}),
            },
            ...(row.set_up ? { setUp: true } : {}),
        };
    });
}
