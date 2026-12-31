/**
 * Projects as the public API sees them: only live ones, only in the caller's
 * Accounts. Creating one creates its default Domain; deleting marks the
 * Project and its Resources deleted and removes its Domains in one
 * statement; the cleanup (src/cleanup.ts) does the rest.
 */
import type { Project } from '@openupstream/sdk';
import type pg from 'pg';
import { unlessUnique } from '../db/errors.js';
import { inTransaction } from '../db/transaction.js';
import { defaultHostname } from '../domains/store.js';
import { type Result, ok } from '../result.js';

interface ProjectRow {
    id: string;
    account_id: string;
    name: string;
    created_at: Date;
}

const toProject = (row: ProjectRow): Project => ({
    id: row.id,
    accountId: row.account_id,
    name: row.name,
    createdAt: row.created_at.toISOString(),
});

const COLUMNS = 'id, account_id, name, created_at';

/** What `listProjects` reads besides the Project: its Resources counted, and whether the caller is a Member of its Account. */
interface ListedRow extends ProjectRow {
    databases: number;
    services: number;
    jobs: number;
    buckets: number;
    member: boolean;
}

/**
 * The live Projects of the Accounts in `accountIds`, and those in
 * `grantedIds`, which a caller reaches through a grant on one of their
 * Databases (decision 139). Each with its Resources counted per kind
 * (decision 175), except those reached through a grant alone.
 */
export async function listProjects(pool: pg.Pool, accountIds: readonly string[], grantedIds: readonly string[] = []): Promise<Project[]> {
    const { rows } = await pool.query<ListedRow>(
        `select ${COLUMNS},
                (select count(*)::int from databases where project_id = projects.id and deleted_at is null) as databases,
                (select count(*)::int from services where project_id = projects.id) as services,
                (select count(*)::int from jobs where project_id = projects.id) as jobs,
                (select count(*)::int from buckets where project_id = projects.id and deleted_at is null) as buckets,
                account_id = any($1) as member
           from projects
          where (account_id = any($1) or id = any($2)) and deleted_at is null
          order by created_at, id`,
        [accountIds, grantedIds],
    );
    return rows.map((row) => ({
        ...toProject(row),
        ...(row.member ? { resources: { databases: row.databases, services: row.services, jobs: row.jobs, buckets: row.buckets } } : {}),
    }));
}

export async function getProject(
    pool: pg.Pool,
    accountIds: readonly string[],
    id: string,
): Promise<Project | undefined> {
    const { rows } = await pool.query<ProjectRow>(
        `select ${COLUMNS} from projects where id = $1 and account_id = any($2) and deleted_at is null`,
        [id, accountIds],
    );
    return rows.map(toProject)[0];
}

export type CreateProjectError = { readonly kind: 'name-taken'; readonly name: string };

/**
 * Creates the Project with its default Domain under `customerDomain`, in one
 * statement. The caller must already be known to be a Member of `accountId`.
 */
export async function createProject(
    pool: pg.Pool,
    accountId: string,
    name: string,
    customerDomain: string,
): Promise<Result<Project, CreateProjectError>> {
    const inserted = await unlessUnique(
        pool.query<ProjectRow>(
            `with project as (
                 insert into projects (account_id, name) values ($1, $2) returning ${COLUMNS}
             ), domain as (
                 insert into domains (project_id, hostname, kind, verified_at)
                 select id, $3, 'default', now() from project
             )
             select ${COLUMNS} from project`,
            [accountId, name, defaultHostname(name, customerDomain)],
        ),
        { kind: 'name-taken', name } as const,
    );
    // An insert … returning without a conflict always returns its row.
    return inserted.ok ? ok(toProject(inserted.value.rows[0] as ProjectRow)) : inserted;
}

/**
 * Marks the Project and its live Databases, Postgres servers and Buckets deleted and deletes
 * its Domains with their Routes and its Mail domains and queued Messages, so nothing of it is served or sent any more;
 * `not-found` when there was no such live Project. One with DNS zones is
 * not deleted (`dns-zones`): a whole domain, e-mail included, would stop
 * being answered (decision 246).
 */
export async function deleteProject(pool: pg.Pool, accountIds: readonly string[], id: string): Promise<'deleted' | 'not-found' | 'dns-zones'> {
    return inTransaction(pool, (client) => deleteLockedProject(client, accountIds, id), (result) => result === 'deleted');
}

async function deleteLockedProject(client: pg.PoolClient, accountIds: readonly string[], id: string): Promise<'deleted' | 'not-found' | 'dns-zones'> {
    // Locked first, in a statement of its own, so that a zone created meanwhile is seen.
    const project = await client.query('select 1 from projects where id = $1 and account_id = any($2) and deleted_at is null for update', [id, accountIds]);
    if (project.rowCount !== 1) {
        return 'not-found';
    }
    if (((await client.query('select 1 from dns_zones where project_id = $1 limit 1', [id])).rowCount ?? 0) > 0) {
        return 'dns-zones';
    }
    // A data-modifying CTE runs to completion whether or not the outer
    // query reads it, so the Resources are marked in the same statement.
    await client.query(
        `with project as (
             update projects set deleted_at = now()
             where id = $1 and account_id = any($2) and deleted_at is null
             returning id, deleted_at
         ), databases as (
             update databases d set deleted_at = project.deleted_at
             from project where d.project_id = project.id and d.deleted_at is null
         ), servers as (
             update postgres_servers s set deleted_at = project.deleted_at
             from project where s.project_id = project.id and s.deleted_at is null
         ), buckets as (
             update buckets b set deleted_at = project.deleted_at
             from project where b.project_id = project.id and b.deleted_at is null
         ), domains as (
             delete from domains d using project where d.project_id = project.id
         ), mail_domains as (
             delete from mail_domains m using project where m.project_id = project.id
         ), mail_messages as (
             delete from mail_messages m using project where m.project_id = project.id
         )
         select id from project`,
        [id, accountIds],
    );
    return 'deleted';
}

/** A Project with its Account's name (decision 183); `deletedAt` set for one deleted whose namespace may still be there. */
export interface ProjectWithAccount {
    readonly id: string;
    readonly name: string;
    readonly accountId: string;
    readonly accountName: string;
    readonly deletedAt: Date | null;
}

/**
 * Every Project of every Account, the deleted ones too until the cleanup
 * removes their rows (decision 188), for the installation's admins only
 * (decision 183). The capacity page lists a deleted one while it has pods,
 * including pods still stopping after its namespace was removed.
 */
export async function listAllProjects(pool: pg.Pool): Promise<ProjectWithAccount[]> {
    const { rows } = await pool.query<{ id: string; name: string; account_id: string; account_name: string; deleted_at: Date | null }>(
        `select p.id, p.name, p.account_id, a.name as account_name, p.deleted_at
           from projects p join accounts a on a.id = p.account_id
          order by a.name, p.name, p.id`,
    );
    return rows.map((row) => ({ id: row.id, name: row.name, accountId: row.account_id, accountName: row.account_name, deletedAt: row.deleted_at }));
}
