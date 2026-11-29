/**
 * Postgres servers of one Project as the public API sees them: only live
 * ones (decision 189, ADR-0015). A server is created with its first
 * Database (store.ts) and deleted with its last; deleting the server
 * deletes all its Databases. The cleanup (src/cleanup.ts) removes the
 * Kubernetes objects and, after the retention window, the backups and the
 * rows.
 */
import type { PostgresServer, Site } from '@openupstream/sdk';
import type pg from 'pg';

interface ServerRow {
    id: string;
    project_id: string;
    name: string;
    home_site: Site;
    memory_mb: number;
    storage_gb: number;
    auto_grow: boolean;
    max_storage_gb: number | null;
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
    createdAt: row.created_at.toISOString(),
    databases: row.databases,
});

const SELECT = `select s.id, s.project_id, s.name, s.home_site, s.memory_mb, s.storage_gb, s.auto_grow, s.max_storage_gb, s.created_at,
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
