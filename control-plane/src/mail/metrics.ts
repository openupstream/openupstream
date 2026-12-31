/**
 * What Mail tells Prometheus for the platform alerts (ARCHITECTURE.md,
 * "Mail"; decision 266): read from the rows, so every replica answers the
 * same. The rules are in infra/monitoring/rules.yaml.
 */
import type { MailPauseReason, MailPool } from '@openupstream/sdk';
import type pg from 'pg';

/** An answer that names a blocklist our address is on. JavaScript's and Postgres's syntax. */
export const BLOCKLIST_NAMED = 'spamhaus|spamcop|barracuda|sorbs|dnsbl|(block|black|deny) ?list';
/** Fewer deliveries of a destination that went wrong or wait are left out: one mailbox says nothing about us. */
const MIN_TROUBLED = 5;
/** Destinations served at most: a label each. */
const MAX_DESTINATIONS = 50;

export interface MailMetrics {
    /** Due and not a paused Account's; `waitedSeconds`: since the oldest was due. */
    readonly due: readonly { readonly pool: MailPool; readonly count: number; readonly waitedSeconds: number }[];
    readonly senders: readonly { readonly pool: MailPool; readonly silentSeconds: number }[];
    /** Recipients in the last hour, by what their servers answered. */
    readonly destinations: readonly { readonly pool: MailPool; readonly destination: string; readonly delivered: number; readonly deferred: number; readonly refused: number }[];
    /**
     * Queued for over an hour. A destination that refuses every connection
     * has few events: the sender tries it with one delivery now and then and
     * gives the others back.
     */
    readonly waiting: readonly { readonly pool: MailPool; readonly destination: string; readonly count: number }[];
    /** Deliveries of the last hour whose answer named a blocklist. */
    readonly blocklisted: readonly { readonly pool: MailPool; readonly count: number }[];
    /** Paused by a threshold within the last day. */
    readonly paused: readonly { readonly accountId: string; readonly reason: MailPauseReason }[];
}

export async function readMailMetrics(pool: pg.Pool): Promise<MailMetrics> {
    const [due, senders, destinations, waiting, blocklisted, paused] = await Promise.all([
        pool.query<{ pool: MailPool; count: number; waited: number }>(
            `select p.pool, count(d.id)::int as count, coalesce(extract(epoch from now() - min(d.next_attempt_at)), 0)::float8 as waited
             from unnest(array['main', 'probation']) p (pool)
             left join mail_deliveries d on d.pool = p.pool and d.state = 'queued' and d.next_attempt_at <= now()
                  and not exists (select 1 from mail_accounts a where a.account_id = d.account_id and a.paused_at is not null)
             group by p.pool order by p.pool`,
        ),
        // A sender that is gone for a week was taken away on purpose.
        pool.query<{ pool: MailPool; silent: number }>(
            `select pool, extract(epoch from now() - asked_at)::float8 as silent from mail_senders where asked_at > now() - interval '7 days' order by pool`,
        ),
        pool.query<{ pool: MailPool; destination: string; delivered: number; deferred: number; refused: number }>(
            `select d.pool, lower(split_part(e.recipient, '@', 2)) as destination,
                    count(distinct d.id) filter (where e.type = 'delivered')::int as delivered,
                    count(distinct d.id) filter (where e.type = 'deferred')::int as deferred,
                    count(distinct d.id) filter (where e.bounce = 'refused')::int as refused
             from mail_events e join mail_deliveries d on d.message_id = e.message_id and d.recipient = e.recipient
             where e.happened_at > now() - interval '1 hour'
             group by 1, 2
             having count(distinct d.id) filter (where e.type = 'deferred' or e.bounce = 'refused') >= $1
             order by count(distinct d.id) filter (where e.type = 'deferred' or e.bounce = 'refused') desc, 1, 2 limit $2`,
            [MIN_TROUBLED, MAX_DESTINATIONS],
        ),
        pool.query<{ pool: MailPool; destination: string; count: number }>(
            `select d.pool, lower(split_part(d.recipient, '@', 2)) as destination, count(*)::int as count
             from mail_deliveries d
             where d.state = 'queued' and d.created_at < now() - interval '1 hour'
               and not exists (select 1 from mail_accounts a where a.account_id = d.account_id and a.paused_at is not null)
             group by 1, 2 having count(*) >= $1 order by count(*) desc, 1, 2 limit $2`,
            [MIN_TROUBLED, MAX_DESTINATIONS],
        ),
        pool.query<{ pool: MailPool; count: number }>(
            `select p.pool, count(distinct b.id)::int as count from unnest(array['main', 'probation']) p (pool)
             left join (
                 select d.id, d.pool from mail_events e join mail_deliveries d on d.message_id = e.message_id and d.recipient = e.recipient
                 where e.happened_at > now() - interval '1 hour' and (e.type = 'deferred' or e.bounce = 'refused') and e.response ~* $1
             ) b on b.pool = p.pool
             group by p.pool order by p.pool`,
            [BLOCKLIST_NAMED],
        ),
        pool.query<{ accountId: string; reason: MailPauseReason }>(
            `select account_id as "accountId", pause_reason as reason from mail_accounts
             where paused_at > now() - interval '1 day' and pause_reason <> 'admin' order by paused_at desc limit 50`,
        ),
    ]);
    return {
        due: due.rows.map((row) => ({ pool: row.pool, count: row.count, waitedSeconds: row.waited })),
        senders: senders.rows.map((row) => ({ pool: row.pool, silentSeconds: row.silent })),
        destinations: destinations.rows,
        waiting: waiting.rows,
        blocklisted: blocklisted.rows,
        paused: paused.rows,
    };
}

/** A recipient's domain is a customer's text. */
const label = (value: string): string => value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');

const gauge = (name: string, help: string, samples: readonly (readonly [labels: Readonly<Record<string, string>>, value: number])[]): string[] => [
    `# HELP ${name} ${help}`,
    `# TYPE ${name} gauge`,
    ...samples.map(([labels, value]) => `${name}{${Object.entries(labels).map(([key, text]) => `${key}="${label(text)}"`).join(',')}} ${value}`),
];

/** In Prometheus' text format. */
export const mailMetrics = ({ due, senders, destinations, waiting, blocklisted, paused }: MailMetrics): string =>
    [
        ...gauge('openupstream_mail_due', "Deliveries that are due and not a paused Account's.", due.map((row) => [{ pool: row.pool }, row.count])),
        ...gauge('openupstream_mail_due_waited_seconds', 'How long the oldest due delivery has waited for a sender.', due.map((row) => [{ pool: row.pool }, row.waitedSeconds])),
        ...gauge('openupstream_mail_sender_silent_seconds', "Since when a pool's sender has not asked for deliveries.", senders.map((row) => [{ pool: row.pool }, row.silentSeconds])),
        ...gauge(
            'openupstream_mail_destination_deliveries',
            `Deliveries of the last hour by what a destination answered, for those that deferred or refused ${MIN_TROUBLED} or more.`,
            destinations.flatMap(({ pool, destination, ...counts }) =>
                (['delivered', 'deferred', 'refused'] as const).map((result) => [{ pool, destination, result }, counts[result]] as const),
            ),
        ),
        ...gauge(
            'openupstream_mail_destination_waiting',
            `Deliveries queued for over an hour, for destinations with ${MIN_TROUBLED} or more.`,
            waiting.map((row) => [{ pool: row.pool, destination: row.destination }, row.count]),
        ),
        ...gauge('openupstream_mail_blocklisted', 'Deliveries of the last hour whose answer named a blocklist.', blocklisted.map((row) => [{ pool: row.pool }, row.count])),
        ...gauge('openupstream_mail_account_paused', 'An Account whose sending was paused by a threshold within the last day.', paused.map((row) => [{ account: row.accountId, reason: row.reason }, 1])),
        '',
    ].join('\n');
