/** The demo's table: one ciphertext per user, in the Project's Database. */
import type pg from 'pg';
import type { Entry, Store } from './vault.js';

interface Row {
    user_name: string;
    ciphertext: string;
    stored_at: Date;
}

const toEntry = (row: Row): Entry => ({ user: row.user_name, ciphertext: row.ciphertext, storedAt: row.stored_at.toISOString() });

export async function postgresStore(pool: pg.Pool): Promise<Store> {
    await pool.query(
        `create table if not exists demo_passwords (
             user_name text primary key,
             ciphertext text not null,
             stored_at timestamptz not null default now()
         )`,
    );
    return {
        put: async (user, ciphertext) => {
            await pool.query(
                `insert into demo_passwords (user_name, ciphertext) values ($1, $2)
                 on conflict (user_name) do update set ciphertext = excluded.ciphertext, stored_at = now()`,
                [user, ciphertext],
            );
        },
        get: async (user) => {
            const { rows } = await pool.query<Row>('select user_name, ciphertext, stored_at from demo_passwords where user_name = $1', [user]);
            return rows[0] === undefined ? undefined : toEntry(rows[0]);
        },
        list: async () => {
            const { rows } = await pool.query<Row>('select user_name, ciphertext, stored_at from demo_passwords order by user_name limit 100');
            return rows.map(toEntry);
        },
    };
}
