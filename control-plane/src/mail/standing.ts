/**
 * An Account's standing with Mail (ARCHITECTURE.md, "Mail"; decisions 243,
 * 251 and 266): its pool, its send limit, and the pause that too many
 * bounces or complaints bring. Counted per Account and hour, apart from
 * the Delivery events, which go with their Project.
 */
import { MAIL_LIMITS, type MailAccount, type MailAccountInput, type MailPauseReason, type MailPool, type MailSending } from '@openupstream/sdk';
import type pg from 'pg';
import { inTransaction } from '../db/transaction.js';
import type { Message } from '../mail.js';
import type { Result } from '../result.js';
import type { Db } from '../secrets/store.js';
import { lockQueue } from './lock.js';

/** What is counted; `bounced` is every bounce but for a missing address. */
type Counted = 'accepted' | 'delivered' | 'no_address' | 'bounced' | 'complained';

/** Every hour of which a part is in the last 24, so no 24 hours have more than the limit. */
const LIMIT_WINDOW = `now() - interval '25 hours'`;
const sumOf = (what: Counted, since: string) =>
    `coalesce((select sum(h.count) from mail_account_hours h where h.account_id = a.account_id and h.what = '${what}' and h.hour > ${since}), 0)::int`;
const WEEK = `now() - make_interval(days => ${MAIL_LIMITS.pause.days})`;

/** The Account's own limit or its pool's. */
const limitOf = (row: { readonly pool: MailPool; readonly send_limit: number | null }): number =>
    row.send_limit ?? (row.pool === 'probation' ? MAIL_LIMITS.probation.sendLimit : MAIL_LIMITS.sendLimit);

interface StandingRow {
    pool: MailPool;
    send_limit: number | null;
    paused_at: Date | null;
    pause_reason: MailPauseReason | null;
    accepted: number;
}
const STANDING = `a.pool, a.send_limit, a.paused_at, a.pause_reason, ${sumOf('accepted', LIMIT_WINDOW)} as accepted`;
const pausedOf = (row: Pick<StandingRow, 'paused_at' | 'pause_reason'>): MailSending['paused'] =>
    row.paused_at === null || row.pause_reason === null ? null : { at: row.paused_at.toISOString(), reason: row.pause_reason };

const NEW: StandingRow = { pool: 'probation', send_limit: null, paused_at: null, pause_reason: null, accepted: 0 };

const readStanding = async (db: Db, accountId: string): Promise<StandingRow> =>
    (await db.query<StandingRow>(`select ${STANDING} from mail_accounts a where a.account_id = $1`, [accountId])).rows[0] ?? NEW;

export async function mailSending(db: Db, accountId: string): Promise<MailSending> {
    const row = await readStanding(db, accountId);
    return { probation: row.pool === 'probation', sendLimit: limitOf(row), acceptedLast24h: row.accepted, paused: pausedOf(row) };
}

export interface SendRefusal {
    readonly status: 403 | 429;
    readonly error: string;
}

const WHY: Record<MailPauseReason, string> = {
    bounces: 'too many of its Messages went to addresses that do not exist',
    complaints: 'too many recipients reported its Messages as spam',
    admin: 'the platform paused it',
};

function refusalOf(row: StandingRow, recipients: number): SendRefusal | undefined {
    if (row.pause_reason !== null) {
        return { status: 403, error: `this Account's sending is paused: ${WHY[row.pause_reason]}. Contact support to have it lifted (oup mail status)` };
    }
    const limit = limitOf(row);
    return row.accepted + recipients > limit
        ? {
              status: 429,
              error: `this Account sends to at most ${limit} recipients in 24 hours${row.pool === 'probation' && row.send_limit === null ? ' while it is on probation' : ''}, and has sent to ${row.accepted}; this Message has ${recipients} (oup mail status)`,
          }
        : undefined;
}

/** Why the Account may not send to so many now; undefined when it may. Asked before a Message is built. */
export const sendRefusal = async (db: Db, accountId: string, recipients: number): Promise<SendRefusal | undefined> => refusalOf(await readStanding(db, accountId), recipients);

/** Counts a Message's recipients towards the limit and answers the pool that sends it, or refuses them all. */
export async function takeFromLimit(client: pg.PoolClient, accountId: string, recipients: number): Promise<SendRefusal | { readonly pool: MailPool }> {
    // An Account's calls count one after the other.
    await client.query("select pg_advisory_xact_lock(hashtextextended('mail-limit:' || $1, 0))", [accountId]);
    const row = await readStanding(client, accountId);
    const refused = refusalOf(row, recipients);
    if (refused !== undefined) {
        return refused;
    }
    await client.query('insert into mail_accounts (account_id) values ($1) on conflict do nothing', [accountId]);
    await count(client, accountId, 'accepted', recipients);
    return { pool: row.pool };
}

const count = (client: pg.PoolClient, accountId: string, what: Counted, by: number) =>
    client.query(
        `insert into mail_account_hours as h (account_id, hour, what, count) values ($1, date_trunc('hour', now()), $2, $3)
         on conflict (account_id, hour, what) do update set count = h.count + excluded.count`,
        [accountId, what, by],
    );

/**
 * Counts what became of a delivery and pauses the Account that is over a
 * threshold: a rate, and a number too, since one complaint among a few
 * Messages says nothing. One complaint per Message counts: who got one with
 * several recipients can complain in the others' names. The Message may be
 * gone with its Project. The caller holds the queue's lock; false when
 * nothing was counted.
 */
export async function countOutcome(client: pg.PoolClient, messageId: string, what: Exclude<Counted, 'accepted'>): Promise<boolean> {
    const { rows } = await client.query<{ account_id: string }>(
        what === 'complained'
            ? 'update mail_message_accounts set complained = true where message_id = $1 and not complained returning account_id'
            : 'select account_id from mail_message_accounts where message_id = $1',
        [messageId],
    );
    const accountId = rows[0]?.account_id;
    if (accountId === undefined) {
        return false;
    }
    await count(client, accountId, what, 1);
    if (what === 'delivered') {
        await client.query('update mail_accounts set delivered = delivered + 1 where account_id = $1', [accountId]);
        return true;
    }
    if (what === 'bounced') {
        return true;
    }
    const { pause } = MAIL_LIMITS;
    await client.query(
        `with week as (
             select ${sumOf('delivered', WEEK)} as delivered, ${sumOf('no_address', WEEK)} as no_address, ${sumOf('bounced', WEEK)} as bounced, ${sumOf('complained', WEEK)} as complained
             from mail_accounts a where a.account_id = $1
         ), judged as (
             select case when complained >= $2 and complained >= $3::float8 * delivered then 'complaints'
                         when no_address >= $4 and no_address >= $5::float8 * (delivered + no_address + bounced) then 'bounces' end as reason from week
         )
         update mail_accounts set paused_at = now(), pause_reason = judged.reason, notice = 'paused', notice_at = now()
         from judged where account_id = $1 and paused_at is null and judged.reason is not null`,
        [accountId, pause.complaints, pause.complaintRate, pause.bounces, pause.bounceRate],
    );
    return true;
}

interface AccountRow extends StandingRow {
    account_id: string;
    name: string;
    clean_since: Date;
    delivered_since: string;
    delivered: number;
    no_address: number;
    bounced: number;
    complained: number;
}

/** Every Account that has sent, or `accountId` alone: the paused first, then by what they send. */
export async function listMailAccounts(db: Db, accountId?: string): Promise<MailAccount[]> {
    const { rows } = await db.query<AccountRow>(
        `select ${STANDING}, a.account_id, n.name, a.clean_since, a.delivered as delivered_since,
                ${sumOf('delivered', WEEK)} as delivered, ${sumOf('no_address', WEEK)} as no_address, ${sumOf('bounced', WEEK)} as bounced, ${sumOf('complained', WEEK)} as complained
         from mail_accounts a join accounts n on n.id = a.account_id
         where $1::uuid is null or a.account_id = $1
         order by a.paused_at desc nulls last, accepted desc, n.name, a.account_id limit 500`,
        [accountId ?? null],
    );
    return rows.map((row) => ({
        accountId: row.account_id,
        accountName: row.name,
        pool: row.pool,
        sendLimit: limitOf(row),
        ownLimit: row.send_limit,
        acceptedLast24h: row.accepted,
        paused: pausedOf(row),
        cleanSince: row.clean_since.toISOString(),
        deliveredSince: Number(row.delivered_since),
        week: { delivered: row.delivered, noAddress: row.no_address, bounced: row.bounced, complained: row.complained },
    }));
}

/** An admin's change; undefined if there is no such Account. Lifting a pause starts its rates and its clean history anew. */
export async function changeMailAccount(pool: pg.Pool, accountId: string, input: MailAccountInput): Promise<MailAccount | undefined> {
    return inTransaction(
        pool,
        async (client) => {
            await lockQueue(client);
            await client.query('insert into mail_accounts (account_id) select id from accounts where id = $1 on conflict do nothing', [accountId]);
            if (input.sendLimit !== undefined) {
                await client.query('update mail_accounts set send_limit = $2 where account_id = $1', [accountId, input.sendLimit]);
            }
            if (input.pool !== undefined) {
                // On probation anew, or the next pass would end it at once.
                await client.query(
                    `update mail_accounts set pool = $2, clean_since = case when $2 = 'probation' then now() else clean_since end,
                         delivered = case when $2 = 'probation' then 0 else delivered end
                     where account_id = $1 and pool <> $2`,
                    [accountId, input.pool],
                );
            }
            if (input.paused === true) {
                await client.query(
                    `update mail_accounts set paused_at = now(), pause_reason = 'admin', notice = 'paused', notice_at = now() where account_id = $1 and paused_at is null`,
                    [accountId],
                );
            }
            if (input.paused === false) {
                // Owners who were never told of the pause are not told of its end.
                const lifted = await client.query(
                    `update mail_accounts set paused_at = null, pause_reason = null, clean_since = now(), delivered = 0,
                         notice = case when notice = 'paused' then null else 'lifted' end,
                         notice_at = case when notice = 'paused' then null else now() end
                     where account_id = $1 and paused_at is not null`,
                    [accountId],
                );
                if (lifted.rowCount !== 0) {
                    await client.query(`delete from mail_account_hours where account_id = $1 and what <> 'accepted'`, [accountId]);
                }
            }
            return (await listMailAccounts(client, accountId))[0];
        },
        () => true,
    );
}

export const pauseMessage = (notice: { readonly accountName: string; readonly reason: MailPauseReason | null }, platformDomain: string): Message =>
    notice.reason === null
        ? {
              subject: `${notice.accountName} can send e-mail again`,
              text: [
                  `The pause on e-mail from the Account ${notice.accountName} on ${platformDomain} is lifted. New Messages are accepted,`,
                  `and those that waited for less than ${MAIL_LIMITS.giveUpHours} hours are being delivered.`,
                  '',
                  'You get this e-mail as an owner of the Account.',
              ].join('\n'),
          }
        : {
              subject: `E-mail from ${notice.accountName} is paused`,
              text: [
                  `The Account ${notice.accountName} on ${platformDomain} cannot send e-mail for now: ${WHY[notice.reason]}.`,
                  `New Messages are refused with status 403. Those already accepted wait, and are given up ${MAIL_LIMITS.giveUpHours} hours after they were sent.`,
                  '',
                  'To see what happened, in one of its Projects:',
                  '    oup mail status',
                  '    oup mail log --type bounced',
                  '    oup mail log --type complained',
                  'Then contact support with the cause and what you changed, to have the pause lifted.',
                  '',
                  'You get this e-mail as an owner of the Account.',
              ].join('\n'),
          };

export interface MailAccountsDeps {
    readonly pool: pg.Pool;
    readonly log: (entry: Readonly<Record<string, unknown>>) => void;
    /** Undefined: the installation sends no e-mail of its own, so owners get none. */
    readonly sendMail?: ((to: string, message: Message) => Promise<Result<void, string>>) | undefined;
    readonly platformDomain: string;
}

/** Moves Accounts with a clean history to the main pool, tells owners of a pause or its end, and drops old counts. */
export async function mailAccountsPass(deps: MailAccountsDeps): Promise<void> {
    const promoted = await inTransaction(
        deps.pool,
        async (client) => {
            await lockQueue(client);
            await client.query('delete from mail_account_hours where hour < now() - make_interval(days => $1)', [MAIL_LIMITS.pause.days + 1]);
            await client.query('delete from mail_message_accounts where created_at < now() - make_interval(days => $1)', [MAIL_LIMITS.eventDays]);
            const { rows } = await client.query<{ account_id: string }>(
                `update mail_accounts set pool = 'main'
                 where pool = 'probation' and paused_at is null and delivered >= $1 and clean_since <= now() - make_interval(days => $2) returning account_id`,
                [MAIL_LIMITS.probation.delivered, MAIL_LIMITS.probation.days],
            );
            return rows;
        },
        () => true,
    );
    for (const { account_id: accountId } of promoted) {
        deps.log({ msg: 'mail: an Account is out of probation', accountId });
    }
    await tellOwners(deps);
}

/** Once per pause and lift; one that reached nobody is tried again in an hour. */
async function tellOwners({ pool, log, sendMail, platformDomain }: MailAccountsDeps): Promise<void> {
    if (sendMail === undefined) {
        await pool.query('update mail_accounts set notice = null, notice_at = null where notice is not null');
        return;
    }
    const { rows } = await pool.query<{ account_id: string; name: string; notice: 'paused' | 'lifted'; pause_reason: MailPauseReason | null; owners: string[] }>(
        `select a.account_id, n.name, a.notice, a.pause_reason,
                array(select m.email from members m where m.account_id = a.account_id and m.role = 'owner' order by m.created_at) as owners
         from mail_accounts a join accounts n on n.id = a.account_id where a.notice is not null and a.notice_at <= now()`,
    );
    for (const row of rows) {
        const message = pauseMessage({ accountName: row.name, reason: row.notice === 'lifted' ? null : row.pause_reason }, platformDomain);
        const sent = await Promise.all(row.owners.map((owner) => sendMail(owner, message)));
        const failed = sent.filter((result) => !result.ok).length;
        const again = row.owners.length > 0 && failed === row.owners.length;
        // Of this notice only: a pause lifted meanwhile has another.
        await pool.query(
            again
                ? `update mail_accounts set notice_at = now() + interval '1 hour' where account_id = $1 and notice = $2`
                : 'update mail_accounts set notice = null, notice_at = null where account_id = $1 and notice = $2',
            [row.account_id, row.notice],
        );
        log({ msg: again ? 'mail: owners not told, tried again in an hour' : 'mail: owners told', notice: row.notice, reason: row.pause_reason, accountId: row.account_id, owners: row.owners.length, failed });
    }
}
