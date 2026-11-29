/**
 * The Postgres role of a Service or Job in a Database it names
 * (ARCHITECTURE.md, decision 173; ADR-0014): `svc_<name>` or `job_<name>`,
 * with a password generated here and sealed with the Project's data key.
 * It can connect and nothing else; what it may do is the customer's SQL.
 *
 * A role lives as long as its Service or Job. It is `active` while the
 * definition names the Database with `own`, and has no login otherwise;
 * naming the Database again gives it back, with the grants it had. The
 * control plane writes its password into the Secret CloudNativePG and the
 * definition's pods read (secrets/render.ts), and the Databases operator
 * adds the role to the Cluster. A role is `ready` once its Database has
 * said it is there with its login (./readiness.ts), and not again from
 * the moment its login is taken away.
 */
import { randomUUID } from 'node:crypto';
import { type DefinitionRoleRow, type Id, databaseRoleSecret, definitionRoleName } from '@openupstream/sdk';
import type pg from 'pg';
import { type Result, ok } from '../result.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { type SecretStoreError, openProjectValue, sealProjectValue } from '../secrets/store.js';
import { generatePassword } from './roles.js';

export interface Definition {
    readonly kind: 'service' | 'job';
    readonly id: Id;
    readonly name: string;
}

/** Binds a role's sealed password to its row, like a Secret's name; the `/` keeps it apart from Secrets. */
const sealedName = (roleId: Id): string => `definition-role/${roleId}`;

const ownerColumn = (definition: Pick<Definition, 'kind'>): 'service_id' | 'job_id' => (definition.kind === 'service' ? 'service_id' : 'job_id');

/**
 * Makes the definition's roles what its list says: one active role in each
 * Database of `own`, the ids of the Databases it names with a role of its
 * own, and no login in any other where it has one. A role that exists
 * keeps its password. A role of that name left by a deleted definition is
 * taken over as it is.
 */
export async function syncDefinitionRoles(
    pool: pg.Pool,
    kek: KeyEncryptionKey,
    projectId: Id,
    definition: Definition,
    own: readonly Id[],
): Promise<Result<void, SecretStoreError>> {
    const column = ownerColumn(definition);
    const name = definitionRoleName(definition);
    // What it has already keeps its password and needs no new one sealed.
    const has = await pool.query<{ database_id: string }>(`select database_id from definition_roles where ${column} = $1 and active`, [definition.id]);
    const there = new Set(has.rows.map((row) => row.database_id));
    for (const databaseId of own.filter((id) => !there.has(id))) {
        // A role taken over keeps its id; a new one gets one.
        const taken = await pool.query<{ id: string }>('select id from definition_roles where database_id = $1 and name = $2', [databaseId, name]);
        const id = taken.rows[0]?.id ?? randomUUID();
        // The role is one per Postgres server (decision 189): where the definition has it in another Database
        // of the same server, this row gets that password, so both Secrets hold the one the role has.
        const sibling = await siblingPassword(pool, kek, projectId, definition, databaseId);
        if (!sibling.ok) {
            return sibling;
        }
        const sealed = await sealProjectValue(pool, kek, projectId, sealedName(id), sibling.value ?? generatePassword());
        if (!sealed.ok) {
            return sealed;
        }
        // Waits for a cleanup of that role that is under way (./cleanup.ts), which holds its row.
        const made = await pool.query<{ id: string }>(
            `insert into definition_roles (id, database_id, ${column}, name, password) values ($1, $2, $3, $4, $5)
             on conflict (database_id, name) do update set ${column} = excluded.${column}, active = true, dropped_at = null, ready_at = null,
                 password = case when $6 then excluded.password else definition_roles.password end
             returning id`,
            [id, databaseId, definition.id, name, sealed.value, sibling.value !== undefined],
        );
        // A role taken over keeps its id, and so its Secret's name: a removal queued when it was dropped is taken back.
        await pool.query('delete from env_secret_removals where project_id = $1 and name = $2', [projectId, databaseRoleSecret({ id: made.rows[0]?.id ?? id })]);
    }
    await pool.query(`update definition_roles set active = false, ready_at = null where ${column} = $1 and active and not (database_id = any ($2::uuid[]))`, [definition.id, [...own]]);
    return ok(undefined);
}

/**
 * The password of the definition's role in another Database on the same
 * Postgres server as `databaseId`, opened; undefined when it has none
 * there. The oldest such row's, so every row agrees on one.
 */
async function siblingPassword(
    pool: pg.Pool,
    kek: KeyEncryptionKey,
    projectId: Id,
    definition: Definition,
    databaseId: Id,
): Promise<Result<string | undefined, SecretStoreError>> {
    const { rows } = await pool.query<{ id: string; password: Buffer }>(
        `select r.id, r.password from definition_roles r
         join databases d on d.id = r.database_id
         join databases target on target.id = $2 and target.server_id = d.server_id
         where r.${ownerColumn(definition)} = $1 and r.database_id <> $2 and r.dropped_at is null
         order by r.created_at, r.id limit 1`,
        [definition.id, databaseId],
    );
    const row = rows[0];
    if (row === undefined) {
        return ok(undefined);
    }
    return openProjectValue(pool, kek, projectId, sealedName(row.id), row.password);
}

export interface DefinitionRole {
    readonly id: Id;
    readonly name: string;
    readonly password: string;
}

/** The roles of the Project's live Databases that may log in, opened, for the Secrets CloudNativePG and the pods read. */
export async function projectDefinitionRoles(pool: pg.Pool, kek: KeyEncryptionKey, projectId: Id): Promise<Result<readonly DefinitionRole[], SecretStoreError>> {
    const { rows } = await pool.query<{ id: string; name: string; password: Buffer }>(
        `select r.id, r.name, r.password from definition_roles r join databases d on d.id = r.database_id
         where d.project_id = $1 and d.deleted_at is null and r.active and r.dropped_at is null and (r.service_id is not null or r.job_id is not null)
         order by r.created_at, r.id`,
        [projectId],
    );
    const roles: DefinitionRole[] = [];
    for (const row of rows) {
        const password = await openProjectValue(pool, kek, projectId, sealedName(row.id), row.password);
        if (!password.ok) {
            return password;
        }
        roles.push({ id: row.id, name: row.name, password: password.value });
    }
    return ok(roles);
}

/**
 * Every Service's and Job's role per live Database, as the Databases
 * operator adds it to the Cluster. One whose definition no longer names
 * the Database stays without a login; one whose definition is deleted
 * too, until its grants are taken away (./cleanup.ts), and is then
 * `dropped`.
 */
export async function definitionRolesByDatabase(pool: pg.Pool): Promise<ReadonlyMap<Id, readonly DefinitionRoleRow[]>> {
    const { rows } = await pool.query<{ id: string; database_id: string; name: string; login: boolean; dropped: boolean }>(
        `select r.id, r.database_id, r.name, r.active and (r.service_id is not null or r.job_id is not null) as login,
                r.dropped_at is not null as dropped
         from definition_roles r join databases d on d.id = r.database_id
         where d.deleted_at is null
         order by r.created_at, r.id`,
    );
    const byDatabase = new Map<Id, DefinitionRoleRow[]>();
    for (const row of rows) {
        const role: DefinitionRoleRow = { id: row.id, name: row.name, login: row.login && !row.dropped, ...(row.dropped ? { dropped: true as const } : {}) };
        byDatabase.set(row.database_id, [...(byDatabase.get(row.database_id) ?? []), role]);
    }
    return byDatabase;
}

/**
 * Gives every Service and Job of the Project the roles its list asks for
 * and it has not: a definition is stored before its roles, so a failure in
 * between would leave it waiting for a role nobody makes. Run by the
 * secrets pass, before it writes the roles' Secrets.
 */
export async function repairDefinitionRoles(pool: pg.Pool, kek: KeyEncryptionKey, projectId: Id): Promise<Result<void, SecretStoreError>> {
    const missing = (table: 'services' | 'jobs', kind: 'service' | 'job', column: 'service_id' | 'job_id') =>
        `select '${kind}' as kind, t.id, t.name,
                array(select (x.e->>'id')::uuid from jsonb_array_elements(t.databases) x(e)
                      join databases d on d.id = (x.e->>'id')::uuid and d.deleted_at is null
                      where x.e->>'access' = 'own') as own
         from ${table} t
         where t.project_id = $1 and exists (
             select 1 from jsonb_array_elements(t.databases) x(e)
             join databases d on d.id = (x.e->>'id')::uuid and d.deleted_at is null
             where x.e->>'access' = 'own'
               and not exists (select 1 from definition_roles r where r.database_id = d.id and r.${column} = t.id and r.active))`;
    const { rows } = await pool.query<{ kind: 'service' | 'job'; id: string; name: string; own: string[] }>(
        `${missing('services', 'service', 'service_id')} union all ${missing('jobs', 'job', 'job_id')}`,
        [projectId],
    );
    for (const row of rows) {
        const synced = await syncDefinitionRoles(pool, kek, projectId, { kind: row.kind, id: row.id, name: row.name }, row.own);
        if (!synced.ok) {
            return synced;
        }
    }
    return ok(undefined);
}
