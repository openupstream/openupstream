/**
 * Deleting the Postgres role of a deleted Service or Job (ARCHITECTURE.md,
 * decision 173; ADR-0014). Postgres drops no role that holds grants, and
 * nothing of the platform's is a superuser in a customer's Database. So a
 * Database made since has a function that takes away the grants of one
 * such role, and a role, `oup_admin`, that may call it and nothing else
 * (the Databases operator's CLEANUP_SQL).
 *
 * The control plane generates `oup_admin`'s password, seals it with the
 * Project's data key and writes it into the Secret CloudNativePG reads it
 * from (secrets/render.ts). The pass below connects as it to each Database
 * that has a role left by a deleted definition, calls the function for
 * that role, and marks the role dropped: the Databases operator then
 * removes it from the Cluster. A Database it cannot reach is tried again
 * by the next pass; the role cannot log in meanwhile.
 *
 * The control plane connects to a customer's Database for this and to ask
 * whether a role is there (./readiness.ts), both as `oup_admin`. Here it
 * runs one statement, with a role name of the form the platform makes,
 * which the function checks again.
 */
import { ADMIN_ROLE, CLEANUP_FUNCTION, type Id, PLATFORM_SCHEMA, databaseAdminSecret, databasePrimaryHost, databaseRoleSecret, postgresNamesOf, projectNamespace } from '@openupstream/sdk';
import pg from 'pg';
import { inTransaction } from '../db/transaction.js';
import type { SecretManifest } from '../kube.js';
import { type Result, err, ok } from '../result.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { type SecretStoreError, openProjectValue, sealProjectValue } from '../secrets/store.js';
import { generatePassword } from './roles.js';

/** Binds `oup_admin`'s sealed password to its Database, like a Secret's name. */
const sealedName = (databaseId: Id): string => `database-admin/${databaseId}`;

/** A role the platform made for a Service or Job; the function in the Database checks the same. */
const DEFINITION_ROLE = /^(svc|job)_[a-z0-9_]{1,59}$/;

/** `oup_admin`'s password in a Database, opened from what its row holds sealed. */
export const adminPasswordOf = (pool: pg.Pool, kek: KeyEncryptionKey, projectId: Id, databaseId: Id, sealed: Buffer): Promise<Result<string, SecretStoreError>> =>
    openProjectValue(pool, kek, projectId, sealedName(databaseId), sealed);

export interface AdminCredentials {
    readonly databaseId: Id;
    readonly password: string;
}

/**
 * `oup_admin`'s password in each live Postgres server of the Project that
 * has the cleanup function, opened; one that has none yet gets one,
 * generated and sealed here. `oup_admin` is one per server (decision 189):
 * its password is kept on the server's founding Database row, whose id is
 * the server's, also once that Database is deleted. Two passes at once may
 * each seal one: the row keeps the first, and the next pass reads that.
 */
export async function projectAdminCredentials(pool: pg.Pool, kek: KeyEncryptionKey, projectId: Id): Promise<Result<readonly AdminCredentials[], SecretStoreError>> {
    const founding = `from databases d join postgres_servers s on s.id = d.server_id
         where d.project_id = $1 and d.id = d.server_id and s.deleted_at is null and d.cleanup`;
    const without = await pool.query<{ id: string }>(`select d.id ${founding} and d.admin_password is null`, [projectId]);
    for (const { id } of without.rows) {
        const sealed = await sealProjectValue(pool, kek, projectId, sealedName(id), generatePassword());
        if (!sealed.ok) {
            return sealed;
        }
        await pool.query('update databases set admin_password = $2 where id = $1 and admin_password is null', [id, sealed.value]);
    }
    const { rows } = await pool.query<{ id: string; admin_password: Buffer }>(
        `select d.id, d.admin_password ${founding} and d.admin_password is not null order by d.created_at, d.id`,
        [projectId],
    );
    const credentials: AdminCredentials[] = [];
    for (const row of rows) {
        const password = await adminPasswordOf(pool, kek, projectId, row.id, row.admin_password);
        if (!password.ok) {
            return password;
        }
        credentials.push({ databaseId: row.id, password: password.value });
    }
    return ok(credentials);
}

/** The Secret CloudNativePG reads `oup_admin`'s password from; the reload label makes it apply a changed one at once. */
export const adminSecretManifest = (projectId: Id, credentials: AdminCredentials): SecretManifest => ({
    apiVersion: 'v1',
    kind: 'Secret',
    type: 'kubernetes.io/basic-auth',
    metadata: {
        name: databaseAdminSecret({ id: credentials.databaseId }),
        namespace: projectNamespace(projectId),
        labels: { 'openupstream.io/project-id': projectId, 'app.kubernetes.io/managed-by': 'openupstream-control-plane', 'cnpg.io/reload': 'true' },
    },
    data: {
        username: Buffer.from(ADMIN_ROLE, 'utf8').toString('base64'),
        password: Buffer.from(credentials.password, 'utf8').toString('base64'),
    },
});

/** Where and as whom the cleanup function is called for one role. */
export interface CleanupCall {
    readonly host: string;
    /** The Postgres database the role is in (decision 189: `app` in a Database from before). */
    readonly database: string;
    readonly password: string;
    readonly role: string;
}

/** Calls the cleanup function for `role`; an error says why it could not (the Database down, `oup_admin` without its login yet). */
export type RunCleanup = (call: CleanupCall) => Promise<Result<void, string>>;

const CONNECT_TIMEOUT_MS = 5_000;
const STATEMENT_TIMEOUT_MS = 30_000;

/**
 * Connects to the Database's primary as `oup_admin`, over TLS, and calls
 * the function. The certificate is CloudNativePG's own and is not checked:
 * the address is the cluster's own Service name, and what is sent is a
 * password that works for this one function.
 */
export const runCleanup: RunCleanup = async (call) => {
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
        .then(() => client.query(`select ${PLATFORM_SCHEMA}.${CLEANUP_FUNCTION}($1)`, [call.role]))
        .then(
            () => ok(undefined),
            (error: unknown) => err(error instanceof Error ? error.message : String(error)),
        )
        .finally(() => client.end().catch(() => undefined));
};

export interface CleanupDeps {
    readonly pool: pg.Pool;
    readonly kek: KeyEncryptionKey;
    readonly runCleanup: RunCleanup;
    readonly log: (entry: Record<string, unknown>) => void;
}

/** How long a dropped role's row is kept, so the Cluster names it `absent` until CloudNativePG has dropped it. */
export const DROPPED_ROLE_KEPT = '1 day';

/**
 * One pass over the roles that deleted Services and Jobs left in Databases
 * with the cleanup function: takes away each one's grants and marks it
 * dropped, with its Secret queued for removal. The role's row is held
 * while the function is called, so a new definition of its name either
 * took the role over before, and it is left alone, or waits and takes it
 * over after, without grants. After a failed call the other roles of that
 * Database wait for the next pass.
 */
export async function definitionRolesPass(deps: CleanupDeps): Promise<void> {
    const { rows } = await deps.pool.query<{ id: string; name: string; database_id: string; server_id: string; project_id: string; admin_password: Buffer; postgres_name: string | null }>(
        `select r.id, r.name, d.id as database_id, d.server_id, d.project_id, f.admin_password, d.postgres_name
         from definition_roles r join databases d on d.id = r.database_id join projects p on p.id = d.project_id
         join databases f on f.id = d.server_id
         where r.service_id is null and r.job_id is null and r.dropped_at is null
           and d.deleted_at is null and d.cleanup and f.cleanup and f.admin_password is not null and p.deleted_at is null
         order by r.created_at, r.id`,
    );
    const unreachable = new Set<Id>();
    for (const row of rows) {
        if (unreachable.has(row.database_id)) {
            continue;
        }
        if (!DEFINITION_ROLE.test(row.name)) {
            deps.log({ msg: 'cleanup: not a role of a Service or Job; left alone', role: row.name, database: row.database_id });
            continue;
        }
        const password = await adminPasswordOf(deps.pool, deps.kek, row.project_id, row.server_id, row.admin_password);
        if (!password.ok) {
            deps.log({ msg: "cleanup: cannot open the admin role's password", database: row.database_id, error: password.error.kind });
            continue;
        }
        const call: CleanupCall = {
            host: databasePrimaryHost({ id: row.server_id, projectId: row.project_id }),
            database: postgresNamesOf(row.postgres_name === null ? {} : { postgresName: row.postgres_name }).database,
            password: password.value,
            role: row.name,
        };
        const outcome = await inTransaction<'dropped' | 'taken-over' | { readonly error: string }>(
            deps.pool,
            async (client) => {
                const held = await client.query('select 1 from definition_roles where id = $1 and service_id is null and job_id is null and dropped_at is null for update', [row.id]);
                if (held.rowCount !== 1) {
                    return 'taken-over';
                }
                const cleaned = await deps.runCleanup(call);
                if (!cleaned.ok) {
                    return { error: cleaned.error };
                }
                await client.query('update definition_roles set dropped_at = now(), active = false where id = $1', [row.id]);
                await client.query('insert into env_secret_removals (project_id, name) values ($1, $2) on conflict do nothing', [row.project_id, databaseRoleSecret({ id: row.id })]);
                return 'dropped';
            },
            (result) => result === 'dropped',
        );
        if (outcome === 'dropped') {
            deps.log({ msg: 'cleanup: dropped the role of a deleted Service or Job', role: row.name, database: row.database_id });
        } else if (outcome !== 'taken-over') {
            unreachable.add(row.database_id);
            deps.log({ msg: 'cleanup: cannot take away the grants of a role; tried again', role: row.name, database: row.database_id, error: outcome.error });
        }
    }
    await deps.pool.query(`delete from definition_roles where dropped_at < now() - $1::interval`, [DROPPED_ROLE_KEPT]);
}
