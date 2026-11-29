/**
 * The setup of a Database added to a running Postgres server (decision
 * 189, ADR-0015 section 3a): once the operator has made its database, the
 * control plane calls `oup.setup()` in it as `oup_admin`. The function is
 * the superuser's, copied from `template1`, and takes the names from the
 * database it runs in: it gives the owner ADMIN on its two groups and the
 * default privileges that make them cover what the owner creates. The
 * Database is ready only after that (`databases.setup_at`). A server's first
 * Database is set up by its bootstrap, and a restore copies its source's.
 */
import { ADMIN_ROLE, type Id, PLATFORM_SCHEMA, databasePrimaryHost } from '@openupstream/sdk';
import pg from 'pg';
import { type Result, err, ok } from '../result.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { adminPasswordOf } from './cleanup.js';

export const SETUP_FUNCTION = 'setup';

export interface SetupCall {
    readonly host: string;
    readonly database: string;
    readonly password: string;
}

/** Calls `oup.setup()` in the database; an error says why it could not (the database not made yet, the server down). */
export type RunSetup = (call: SetupCall) => Promise<Result<void, string>>;

const CONNECT_TIMEOUT_MS = 5_000;
const STATEMENT_TIMEOUT_MS = 30_000;

/** As the cleanup function's call (./cleanup.ts): over TLS, CloudNativePG's own certificate not checked. */
export const runSetup: RunSetup = async (call) => {
    const client = new pg.Client({
        host: call.host,
        port: 5432,
        user: ADMIN_ROLE,
        password: call.password,
        database: call.database,
        ssl: { rejectUnauthorized: false },
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
        statement_timeout: STATEMENT_TIMEOUT_MS,
    });
    return client
        .connect()
        .then(() => client.query(`select ${PLATFORM_SCHEMA}.${SETUP_FUNCTION}()`))
        .then(
            () => ok(undefined),
            (error: unknown) => err(error instanceof Error ? error.message : String(error)),
        )
        .finally(() => client.end().catch(() => undefined));
};

export interface SetupDeps {
    readonly pool: pg.Pool;
    readonly kek: KeyEncryptionKey;
    readonly runSetup: RunSetup;
    readonly log: (entry: Record<string, unknown>) => void;
    readonly now?: () => number;
}

/** Each Database's last log of a failed call, so one that waits for its database logs once a minute, not every pass. */
const lastLogged = new Map<Id, number>();
const LOG_EVERY_MS = 60_000;

/** One pass over the live Databases that wait for their setup. */
export async function setupPass(deps: SetupDeps): Promise<void> {
    const { rows } = await deps.pool.query<{ id: string; server_id: string; project_id: string; postgres_name: string; admin_password: Buffer }>(
        `select d.id, d.server_id, d.project_id, d.postgres_name, f.admin_password
         from databases d
         join postgres_servers s on s.id = d.server_id
         join databases f on f.id = d.server_id
         join projects p on p.id = d.project_id
         where d.setup_at is null and d.deleted_at is null and s.deleted_at is null and p.deleted_at is null
           and s.layout = 'databases' and d.postgres_name is not null and f.admin_password is not null
         order by d.created_at, d.id`,
    );
    for (const row of rows) {
        const password = await adminPasswordOf(deps.pool, deps.kek, row.project_id, row.server_id, row.admin_password);
        if (!password.ok) {
            deps.log({ msg: "setup: cannot open the admin role's password", database: row.id, error: password.error.kind });
            continue;
        }
        const done = await deps.runSetup({
            host: databasePrimaryHost({ id: row.server_id, projectId: row.project_id }),
            database: row.postgres_name,
            password: password.value,
        });
        if (!done.ok) {
            const now = (deps.now ?? Date.now)();
            if (now - (lastLogged.get(row.id) ?? -LOG_EVERY_MS) >= LOG_EVERY_MS) {
                lastLogged.set(row.id, now);
                deps.log({ msg: 'setup: cannot set the Database up yet; tried again', database: row.id, error: done.error });
            }
            continue;
        }
        await deps.pool.query('update databases set setup_at = now() where id = $1 and setup_at is null', [row.id]);
        lastLogged.delete(row.id);
        deps.log({ msg: 'setup: Database set up', database: row.id });
    }
}
