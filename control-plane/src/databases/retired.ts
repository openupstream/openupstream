/**
 * A deleted Database's name, free again on its server once it is gone
 * (decision 189, ADR-0015): while its server lives on, the name is retired
 * (`postgres_servers.retired_postgres_names`), so the operator keeps its
 * roles absent and no new Database takes it, which could adopt the old
 * database before CloudNativePG dropped it or fight over its roles. Once
 * Postgres has neither its database nor its roles any more, this pass
 * takes it off the list, and a new Database may have the name again. The
 * bootstrap database's owner stays while the server lives (CloudNativePG
 * sets its password at every promotion): a new Database of that name gets
 * it back as its owner, so only the database and the groups must be gone.
 */
import { ADMIN_ROLE, databasePrimaryHost, postgresNamesOf } from '@openupstream/sdk';
import pg from 'pg';
import { type Result, err, ok } from '../result.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { adminPasswordOf } from './cleanup.js';

export interface LeftoversCall {
    readonly host: string;
    /** A live database of the server to connect to: `pg_database` and `pg_roles` are the server's, whichever one. */
    readonly database: string;
    readonly password: string;
    readonly postgresName: string;
    readonly roles: readonly string[];
}

/** How many of the name's database and roles are still there; an error says why it could not be asked. */
export type ReadLeftovers = (call: LeftoversCall) => Promise<Result<number, string>>;

const CONNECT_TIMEOUT_MS = 5_000;
const STATEMENT_TIMEOUT_MS = 10_000;

/** As `oup_admin`, over TLS, the certificate not checked (./cleanup.ts): every role may read these two catalogs. */
export const readLeftovers: ReadLeftovers = async (call) => {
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
        .then(() =>
            client.query<{ left: number }>(
                `select (select count(*) from pg_database where datname = $1)::int + (select count(*) from pg_roles where rolname = any ($2::text[]))::int as left`,
                [call.postgresName, [...call.roles]],
            ),
        )
        .then(
            ({ rows }) => ok(rows[0]?.left ?? 0),
            (error: unknown) => err(error instanceof Error ? error.message : String(error)),
        )
        .finally(() => client.end().catch(() => undefined));
};

export interface RetiredDeps {
    readonly pool: pg.Pool;
    readonly kek: KeyEncryptionKey;
    readonly readLeftovers: ReadLeftovers;
    readonly log: (entry: Record<string, unknown>) => void;
}

/** One pass over the live servers with retired names: frees each whose database and roles are gone. */
export async function retiredNamesPass(deps: RetiredDeps): Promise<void> {
    const { rows } = await deps.pool.query<{
        id: string;
        project_id: string;
        initdb_name: string | null;
        retired_postgres_names: string[];
        admin_password: Buffer;
        connect_to: string | null;
    }>(
        `select s.id, s.project_id, s.initdb_name, s.retired_postgres_names, f.admin_password,
                (select d.postgres_name from databases d
                 where d.server_id = s.id and d.deleted_at is null and d.setup_at is not null and d.postgres_name is not null
                 order by d.created_at, d.id limit 1) as connect_to
         from postgres_servers s
         join databases f on f.id = s.id
         join projects p on p.id = s.project_id
         where s.deleted_at is null and p.deleted_at is null and s.layout = 'databases'
           and cardinality(s.retired_postgres_names) > 0 and f.admin_password is not null
         order by s.id`,
    );
    for (const server of rows) {
        if (server.connect_to === null) {
            continue;
        }
        const password = await adminPasswordOf(deps.pool, deps.kek, server.project_id, server.id, server.admin_password);
        if (!password.ok) {
            deps.log({ msg: "retired names: cannot open the admin role's password", server: server.id, error: password.error.kind });
            continue;
        }
        for (const postgresName of server.retired_postgres_names) {
            const names = postgresNamesOf({ postgresName });
            const left = await deps.readLeftovers({
                host: databasePrimaryHost({ id: server.id, projectId: server.project_id }),
                database: server.connect_to,
                password: password.value,
                postgresName,
                roles: [...(postgresName === server.initdb_name ? [] : [names.owner]), names.connect, names.read, names.write],
            });
            if (!left.ok) {
                deps.log({ msg: 'retired names: cannot ask the server; tried again', server: server.id, error: left.error });
                break;
            }
            if (left.value > 0) {
                continue;
            }
            await deps.pool.query('update postgres_servers set retired_postgres_names = array_remove(retired_postgres_names, $2) where id = $1', [server.id, postgresName]);
            deps.log({ msg: 'retired names: a deleted Database\'s name is free again on its server', server: server.id, postgresName });
        }
    }
}

