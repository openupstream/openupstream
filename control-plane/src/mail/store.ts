/**
 * Mail domains of a Project (ARCHITECTURE.md, "Mail"; decisions 241 and
 * 255): claimed at once, verified when their two DKIM CNAMEs are found, and
 * pending again when those have been gone for the grace period.
 */
import { MAIL_LIMITS, type MailDomain, type MailDomainRecordState, type MailGrant } from '@openupstream/sdk';
import type pg from 'pg';
import { ACCOUNT_HELD, UNIQUE_VIOLATION, unlessCodes } from '../db/errors.js';
import { inTransaction } from '../db/transaction.js';
import { type Result, err, ok } from '../result.js';
import { mailDomainRecords } from './records.js';

export type RecordFinding = Exclude<MailDomainRecordState, 'unchecked'>;

/** What a check found; undefined: could not be looked up, so the state stays as it was. */
export interface FoundStates {
    readonly dkim1: RecordFinding;
    readonly dkim2: RecordFinding;
    readonly bounce: RecordFinding | undefined;
    readonly dmarc: 'found' | 'missing' | undefined;
}

interface MailDomainRow {
    id: string;
    project_id: string;
    domain: string;
    bounce_label: string;
    verified_at: Date | null;
    failing_since: Date | null;
    lost_at: Date | null;
    dkim1_state: RecordFinding | null;
    dkim2_state: RecordFinding | null;
    bounce_state: RecordFinding | null;
    dmarc_state: 'found' | 'missing' | null;
    checked_at: Date | null;
    created_at: Date;
    grants: (Omit<MailGrant, 'createdAt'> & { createdAt: string })[];
}

const COLUMNS =
    'id, project_id, domain, bounce_label, verified_at, failing_since, lost_at, dkim1_state, dkim2_state, bounce_state, dmarc_state, checked_at, created_at';
/** With who may send from it, as a Key has its grants. */
const COLUMNS_WITH_GRANTS = `${COLUMNS},
    coalesce(
        (select json_agg(json_build_object('holder', g.holder, 'id', g.id, 'name', g.name, 'createdAt', g.created_at) order by g.holder desc, g.name)
         from (select 'service' as holder, s.id, s.name, mg.created_at
               from mail_grants mg join services s on s.id = mg.service_id where mg.mail_domain_id = mail_domains.id
               union all
               select 'job', j.id, j.name, mg.created_at
               from mail_grants mg join jobs j on j.id = mg.job_id where mg.mail_domain_id = mail_domains.id) g),
        '[]'::json
    ) as grants`;

const iso = (date: Date | null): string | null => date?.toISOString() ?? null;

const toMailDomain =
    (hostDomain: string) =>
    (row: MailDomainRow): MailDomain => ({
        id: row.id,
        projectId: row.project_id,
        domain: row.domain,
        verification:
            row.verified_at === null
                ? { state: 'pending', lostAt: iso(row.lost_at) }
                : { state: 'verified', verifiedAt: row.verified_at.toISOString(), failingSince: iso(row.failing_since) },
        records: mailDomainRecords({ id: row.id, domain: row.domain, bounceLabel: row.bounce_label }, hostDomain, {
            dkim1: row.dkim1_state ?? 'unchecked',
            dkim2: row.dkim2_state ?? 'unchecked',
            bounce: row.bounce_state ?? 'unchecked',
            dmarc: row.dmarc_state ?? 'unchecked',
        }),
        checkedAt: iso(row.checked_at),
        createdAt: row.created_at.toISOString(),
        // Postgres writes a time in JSON in its own form.
        grants: row.grants.map((grant) => ({ ...grant, createdAt: new Date(grant.createdAt).toISOString() })),
    });

export async function listMailDomains(pool: pg.Pool, hostDomain: string, projectId: string): Promise<MailDomain[]> {
    const { rows } = await pool.query<MailDomainRow>(`select ${COLUMNS_WITH_GRANTS} from mail_domains where project_id = $1 order by domain`, [projectId]);
    return rows.map(toMailDomain(hostDomain));
}

export async function getMailDomain(pool: pg.Pool, hostDomain: string, projectId: string, id: string): Promise<MailDomain | undefined> {
    const { rows } = await pool.query<MailDomainRow>(`select ${COLUMNS_WITH_GRANTS} from mail_domains where id = $1 and project_id = $2`, [id, projectId]);
    return rows.map(toMailDomain(hostDomain))[0];
}

export type CreateMailDomainError =
    | { readonly kind: 'not-found' }
    | { readonly kind: 'claimed' }
    | { readonly kind: 'too-many'; readonly limit: number }
    | { readonly kind: 'held' };

/**
 * Claims the domain for the Project, pending until its records are found.
 * Claims of other Projects do not stand in the way, a verified one neither:
 * its records name its own id, and DNS decides between them. The Project's
 * row is locked, so two creates count each other against the limit.
 */
export async function createMailDomain(
    pool: pg.Pool,
    hostDomain: string,
    projectId: string,
    input: { readonly domain: string; readonly bounceLabel: string },
): Promise<Result<MailDomain, CreateMailDomainError>> {
    return inTransaction(
        pool,
        async (client): Promise<Result<MailDomain, CreateMailDomainError>> => {
            const project = await client.query('select 1 from projects where id = $1 and deleted_at is null for no key update', [projectId]);
            if (project.rowCount !== 1) {
                return err({ kind: 'not-found' });
            }
            const count = await client.query<{ count: string }>('select count(*) from mail_domains where project_id = $1', [projectId]);
            if (Number(count.rows[0]?.count) >= MAIL_LIMITS.maxDomainsPerProject) {
                return err({ kind: 'too-many', limit: MAIL_LIMITS.maxDomainsPerProject });
            }
            const inserted = await unlessCodes<pg.QueryResult<MailDomainRow>, CreateMailDomainError>(
                client.query<MailDomainRow>(
                    // The first check a little later: the customer sets the records only now.
                    `insert into mail_domains (project_id, domain, bounce_label, next_check_at) values ($1, $2, $3, now() + interval '1 minute') returning ${COLUMNS_WITH_GRANTS}`,
                    [projectId, input.domain, input.bounceLabel],
                ),
                { [UNIQUE_VIOLATION]: { kind: 'claimed' }, [ACCOUNT_HELD]: { kind: 'held' } },
            );
            return inserted.ok ? ok(toMailDomain(hostDomain)(inserted.value.rows[0] as MailDomainRow)) : inserted;
        },
        (result) => result.ok,
    );
}

export async function deleteMailDomain(pool: pg.Pool, projectId: string, id: string): Promise<boolean> {
    const deleted = await pool.query('delete from mail_domains where id = $1 and project_id = $2', [id, projectId]);
    return deleted.rowCount === 1;
}

/** A Mail domain as a check needs it. */
export interface CheckedMailDomain {
    readonly id: string;
    readonly domain: string;
    readonly bounceLabel: string;
}

/** What the check of one Mail domain needs, of a caller's Project. */
export async function mailDomainForCheck(pool: pg.Pool, projectId: string, id: string): Promise<CheckedMailDomain | undefined> {
    const { rows } = await pool.query<{ id: string; domain: string; bounce_label: string }>(
        'select id, domain, bounce_label from mail_domains where id = $1 and project_id = $2',
        [id, projectId],
    );
    return rows.map((row) => ({ id: row.id, domain: row.domain, bounceLabel: row.bounce_label }))[0];
}

/** The Mail domains whose check is due, the longest waiting first. */
export async function dueMailDomains(pool: pg.Pool, limit: number): Promise<CheckedMailDomain[]> {
    const { rows } = await pool.query<{ id: string; domain: string; bounce_label: string }>(
        'select id, domain, bounce_label from mail_domains where next_check_at <= now() order by next_check_at limit $1',
        [limit],
    );
    return rows.map((row) => ({ id: row.id, domain: row.domain, bounceLabel: row.bounce_label }));
}

/** After a lookup that failed: again in 10 minutes, with everything else as it was. */
export async function postponeCheck(pool: pg.Pool, id: string): Promise<void> {
    await pool.query("update mail_domains set next_check_at = now() + interval '10 minutes' where id = $1", [id]);
}

/** What a check changed: `lost` when a verified one no longer is; `gone`: deleted meanwhile. */
export type CheckChange = 'verified' | 'lost' | 'unchanged' | 'gone';

/**
 * Records what a check found (decision 255). Both DKIM records found: the
 * Mail domain is verified, and another Project's claim of the same domain
 * that was verified no longer is, since the records name only one of them.
 * Not found: a verified one has the grace period, from the first check that
 * missed them.
 *
 * The next check: hourly while verified; every 10 minutes while a verified
 * one fails; every 5 minutes for three days after a claim or a loss, then
 * every 6 hours.
 */
export async function recordCheck(pool: pg.Pool, id: string, found: FoundStates): Promise<CheckChange> {
    return inTransaction(
        pool,
        async (client): Promise<CheckChange> => {
            const claim = await client.query<{ domain: string }>('select domain from mail_domains where id = $1', [id]);
            const domain = claim.rows[0]?.domain;
            if (domain === undefined) {
                return 'gone';
            }
            // Two claims of one domain are recorded one after the other.
            await client.query("select pg_advisory_xact_lock(hashtextextended('mail-domain:' || $1, 0))", [domain]);
            const before = await client.query<{ verified: boolean }>('select verified_at is not null as verified from mail_domains where id = $1 for update', [id]);
            const verified = before.rows[0]?.verified;
            if (verified === undefined) {
                return 'gone';
            }
            const dkim = found.dkim1 === 'found' && found.dkim2 === 'found';
            if (dkim) {
                await client.query(
                    `update mail_domains set verified_at = null, failing_since = null, lost_at = now(), next_check_at = now()
                     where domain = $1 and id <> $2 and verified_at is not null`,
                    [domain, id],
                );
            }
            const after = await client.query<{ verified: boolean }>(
                `update mail_domains m set
                     verified_at = s.verified_at,
                     failing_since = case when s.verified_at is null or $2 then null else s.failing_since end,
                     lost_at = case when $2 then null when m.verified_at is not null and s.verified_at is null then now() else m.lost_at end,
                     dkim1_state = $3, dkim2_state = $4,
                     bounce_state = coalesce($5, m.bounce_state), dmarc_state = coalesce($6, m.dmarc_state),
                     checked_at = now(),
                     next_check_at = now() + case
                         when $2 then interval '1 hour'
                         when s.verified_at is not null then interval '10 minutes'
                         when m.verified_at is not null or greatest(m.created_at, m.lost_at) > now() - interval '3 days' then interval '5 minutes'
                         else interval '6 hours' end
                 from (
                     select id, coalesce(failing_since, now()) as failing_since,
                            case when $2 then coalesce(verified_at, now())
                                 when failing_since < now() - interval '${MAIL_LIMITS.graceHours} hours' then null
                                 else verified_at end as verified_at
                     from mail_domains where id = $1
                 ) s
                 where m.id = s.id
                 returning m.verified_at is not null as verified`,
                [id, dkim, found.dkim1, found.dkim2, found.bounce ?? null, found.dmarc ?? null],
            );
            const now = after.rows[0]?.verified ?? false;
            return now === verified ? 'unchanged' : now ? 'verified' : 'lost';
        },
        () => true,
    );
}
