/**
 * A Database row for tests, with the Postgres server of its own that every
 * Database has (decision 189): the server under the Database's id and name,
 * with the sizes, Home site, growth and restore; the Database with the rest.
 * Two statements, as a trigger of one table does not see the other's insert
 * made in the same statement.
 */
import type pg from 'pg';

export interface DatabaseFixture {
    readonly projectId: string;
    readonly name: string;
    readonly homeSite?: string;
    readonly memoryMb?: number;
    readonly storageGb?: number;
    readonly autoGrow?: boolean;
    readonly maxStorageGb?: number | null;
    readonly createdAt?: string | Date;
    /** A Database of the Project this one was restored from; its server is the server's source. */
    readonly restoreSourceId?: string;
    /** Other columns of the `databases` row. */
    readonly database?: Readonly<Record<string, unknown>>;
}

export async function insertDatabase(pool: pg.Pool | pg.PoolClient, fixture: DatabaseFixture): Promise<string> {
    const server = await pool.query<{ id: string; created_at: Date }>(
        `insert into postgres_servers (project_id, name, home_site, memory_mb, storage_gb, auto_grow, max_storage_gb, created_at, restore_source_id)
         values ($1, $2, $3, $4, $5, $6, $7, coalesce($8::timestamptz, now()), (select server_id from databases where id = $9))
         returning id, created_at`,
        [
            fixture.projectId,
            fixture.name,
            fixture.homeSite ?? 'hetzner-fsn1',
            fixture.memoryMb ?? 256,
            fixture.storageGb ?? 1,
            fixture.autoGrow ?? true,
            fixture.maxStorageGb ?? null,
            fixture.createdAt ?? null,
            fixture.restoreSourceId ?? null,
        ],
    );
    const { id, created_at } = server.rows[0] as { id: string; created_at: Date };
    const extra = Object.entries(fixture.database ?? {});
    await pool.query(
        `insert into databases (id, project_id, name, server_id, created_at, restore_source_id${extra.map(([column]) => `, ${column}`).join('')})
         values ($1, $2, $3, $1, $4, $5${extra.map((_, index) => `, $${index + 6}`).join('')})`,
        [id, fixture.projectId, fixture.name, created_at, fixture.restoreSourceId ?? null, ...extra.map(([, value]) => value)],
    );
    return id;
}
