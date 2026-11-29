/**
 * The platform's own Account, Project and Database rows (`PLATFORM` in the
 * sdk): the control plane's Database and madAuth's, and the billing
 * service's where one runs. The bootstrap creates the first two from the
 * same ids; seeding the rows hands them over to the operator, which from
 * then on reconciles them like any customer's. The billing Database has no
 * bootstrap: the operator creates it from the seeded row.
 */
import { PLATFORM, type Site } from '@openupstream/sdk';
import type pg from 'pg';
import { inTransaction } from './db/transaction.js';

/** Whether any of the platform's Database rows (the billing one with `billing`) is not there yet. */
export async function platformRowsMissing(pool: pg.Pool, options: { readonly billing: boolean }): Promise<boolean> {
    const { database, authDatabase, billingDatabase } = PLATFORM;
    const ids = (options.billing ? [database, authDatabase, billingDatabase] : [database, authDatabase]).map((d) => d.id);
    const { rows } = await pool.query<{ count: number }>('select count(*)::int as count from databases where id = any($1::uuid[])', [ids]);
    return (rows[0]?.count ?? 0) < ids.length;
}

/**
 * Inserts the rows that are missing, in one transaction, the Databases with
 * `homeSite` (the default Site); never changes or removes existing ones.
 */
export async function seedPlatform(pool: pg.Pool, options: { readonly billing: boolean; readonly homeSite: Site }): Promise<void> {
    const { account, project, database, authDatabase, billingDatabase } = PLATFORM;
    const databases = options.billing ? [database, authDatabase, billingDatabase] : [database, authDatabase];
    const rows = JSON.stringify(
        databases.map((d) => ({
            id: d.id,
            project_id: project.id,
            name: d.name,
            home_site: options.homeSite,
            memory_mb: d.memoryMb,
            storage_gb: d.storageGb,
            created_at: d.createdAt,
        })),
    );
    const recordset = `jsonb_to_recordset($1::jsonb)
        as d(id uuid, project_id uuid, name text, home_site text, memory_mb int, storage_gb int, created_at timestamptz)`;
    await inTransaction(
        pool,
        async (client) => {
            await client.query(
                `with account as (
                     insert into accounts (id, name, created_at) values ($1, $2, $3) on conflict (id) do nothing
                 )
                 insert into projects (id, account_id, name, created_at) values ($4, $1, $5, $6) on conflict (id) do nothing`,
                [account.id, account.name, account.createdAt, project.id, project.name, project.createdAt],
            );
            // Each Database with a Postgres server of its own under its id (decision 189).
            await client.query(
                // The layout `app`: the bootstrap creates them as every Database was created before decision 189.
                `insert into postgres_servers (id, project_id, name, home_site, memory_mb, storage_gb, created_at, layout)
                 select id, project_id, name, home_site, memory_mb, storage_gb, created_at, 'app' from ${recordset}
                 on conflict (id) do nothing`,
                [rows],
            );
            await client.query(
                `insert into databases (id, project_id, name, server_id, created_at, setup_at)
                 select id, project_id, name, id, created_at, created_at from ${recordset}
                 on conflict (id) do nothing`,
                [rows],
            );
        },
        () => true,
    );
}
