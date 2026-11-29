/**
 * Whether a Service's or Job's role is there to log in as (ARCHITECTURE.md,
 * decision 173; ADR-0014). The control plane stores a role, the Databases
 * operator names it in the Cluster, and CloudNativePG creates it: a second
 * or two on a quiet cluster, longer on a busy one, and not at all while the
 * Database is down. Until then the Service's pods could not log in, and a
 * pre-deploy Job could not grant the role anything.
 *
 * So a role is `ready` only once something has said it exists. The pass
 * below asks Postgres itself, as `oup_admin` (./cleanup.ts): the role is in
 * `pg_roles` and may log in. That is true of a new role, of one whose
 * definition names the Database again (its login is back), and of one a
 * new definition took over after it was dropped. A Database from before
 * `oup_admin` is asked through its Cluster's status, where CloudNativePG
 * lists the roles it has set a password for; that list also keeps a role
 * whose login it has taken away, so there a role named again counts as
 * ready at once.
 *
 * The rows the operators read name a role only once it is ready, and a
 * definition that waits for one is `held` (services/store.ts).
 */
import { ADMIN_ROLE, type Id, clusterName, databasePrimaryHost, postgresNamesOf, projectNamespace } from '@openupstream/sdk';
import pg from 'pg';
import type { ControlPlaneKube } from '../kube.js';
import { type Result, err, ok } from '../result.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { adminPasswordOf } from './cleanup.js';

/** Where and as whom Postgres is asked about `roles`. */
export interface LoginsCall {
    readonly host: string;
    /** The Postgres database to connect to (decision 189: `app` in a Database from before). */
    readonly database: string;
    readonly password: string;
    readonly roles: readonly string[];
}

/** Those of `roles` that exist in the Database and may log in; an error says why it could not be asked. */
export type ReadLogins = (call: LoginsCall) => Promise<Result<readonly string[], string>>;

const CONNECT_TIMEOUT_MS = 3_000;
const STATEMENT_TIMEOUT_MS = 5_000;

/**
 * Connects to the Database's primary as `oup_admin`, over TLS, and reads
 * `pg_roles`, which every role may read. The certificate is not checked,
 * as for the cleanup function (./cleanup.ts).
 */
export const readLogins: ReadLogins = async (call) => {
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
        .then(() => client.query<{ rolname: string }>('select rolname from pg_roles where rolname = any ($1::text[]) and rolcanlogin', [[...call.roles]]))
        .then(
            ({ rows }) => ok(rows.map((row) => row.rolname)),
            (error: unknown) => err(error instanceof Error ? error.message : String(error)),
        )
        .finally(() => client.end().catch(() => undefined));
};

export interface ReadinessDeps {
    readonly pool: pg.Pool;
    readonly kek: KeyEncryptionKey;
    readonly kube: Pick<ControlPlaneKube, 'readCluster'>;
    readonly readLogins: ReadLogins;
    readonly log: (entry: Record<string, unknown>) => void;
    /** The time, for how often a Database that cannot be asked is logged; the clock's when absent. */
    readonly now?: () => number;
}

/** A Database that cannot be asked is logged when that starts and then this often: the pass comes by every second. */
const LOG_EVERY_MS = 60_000;
/** When each Database that cannot be asked was last logged; forgotten once it answers. */
const lastLogged = new Map<Id, number>();

interface Waiting {
    id: string;
    name: string;
    database_id: string;
    server_id: string;
    project_id: string;
    /** `oup_admin`'s sealed password; null in a Database from before the role, or one that has none yet. */
    admin_password: Buffer | null;
    postgres_name: string | null;
}

/** The names of `waiting` that exist with a login, as the Database itself or its Cluster says. */
async function loginsOf(deps: ReadinessDeps, database: { readonly id: Id; readonly projectId: Id }, waiting: readonly Waiting[]): Promise<Result<readonly string[], string>> {
    const sealed = waiting[0]?.admin_password ?? null;
    if (sealed === null) {
        const cluster = await deps.kube.readCluster(projectNamespace(database.projectId), clusterName({ id: waiting[0]?.server_id ?? database.id }));
        return cluster.ok ? ok(cluster.value?.rolesWithPassword ?? []) : cluster;
    }
    const password = await adminPasswordOf(deps.pool, deps.kek, database.projectId, waiting[0]?.server_id ?? database.id, sealed);
    if (!password.ok) {
        return err(`cannot open the admin role's password: ${password.error.kind}`);
    }
    const postgresName = waiting[0]?.postgres_name ?? null;
    return deps.readLogins({
        host: databasePrimaryHost({ id: waiting[0]?.server_id ?? database.id, projectId: database.projectId }),
        database: postgresNamesOf(postgresName === null ? {} : { postgresName }).database,
        password: password.value,
        roles: waiting.map((role) => role.name),
    });
}

/**
 * One pass over the roles of Services and Jobs that nothing has confirmed
 * yet: asks each one's Database, once for all its roles, and marks those
 * that are there. A Database that cannot be asked is asked again by the
 * next pass; its definitions wait.
 */
export async function roleReadinessPass(deps: ReadinessDeps): Promise<void> {
    const { rows } = await deps.pool.query<Waiting>(
        `select r.id, r.name, d.id as database_id, d.server_id, d.project_id, case when d.cleanup and s.cleanup then s.admin_password end as admin_password, d.postgres_name
         from definition_roles r join databases d on d.id = r.database_id join projects p on p.id = d.project_id
         join postgres_servers s on s.id = d.server_id
         where r.ready_at is null and r.active and r.dropped_at is null and (r.service_id is not null or r.job_id is not null)
           and d.deleted_at is null and p.deleted_at is null
         order by d.id, r.created_at, r.id`,
    );
    const byDatabase = rows.reduce((map, row) => map.set(row.database_id, [...(map.get(row.database_id) ?? []), row]), new Map<Id, Waiting[]>());
    for (const [databaseId, waiting] of byDatabase) {
        const projectId = waiting[0]?.project_id ?? '';
        const logins = await loginsOf(deps, { id: databaseId, projectId }, waiting);
        if (!logins.ok) {
            const now = (deps.now ?? Date.now)();
            if (now - (lastLogged.get(databaseId) ?? -LOG_EVERY_MS) >= LOG_EVERY_MS) {
                lastLogged.set(databaseId, now);
                deps.log({ msg: 'role readiness: cannot ask the Database; asked again', database: databaseId, error: logins.error });
            }
            continue;
        }
        lastLogged.delete(databaseId);
        const there = new Set(logins.value);
        const ready = waiting.filter((role) => there.has(role.name)).map((role) => role.id);
        if (ready.length > 0) {
            // Only a role still asked for: one taken away or named again meanwhile is looked at by the next pass.
            await deps.pool.query('update definition_roles set ready_at = now() where id = any ($1::uuid[]) and ready_at is null and active and dropped_at is null', [ready]);
        }
    }
}
