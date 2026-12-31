/**
 * Mail's queue (ARCHITECTURE.md, "Mail"; decisions 248, 249 and 258): what
 * the sender leases through the internal API and the outcomes it reports.
 *
 * A lease counts as an attempt when it is given, not when its outcome is
 * reported, and moves the delivery's next attempt to its own end: a sender
 * that dies, or a Message that kills it, costs that delivery an attempt
 * and never blocks the queue.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { MAIL_LIMITS, type MailLease, type MailOutcome, type MailPool } from '@openupstream/sdk';
import type pg from 'pg';
import { inTransaction } from '../db/transaction.js';
import { type Result, ok } from '../result.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { type SecretStoreError, openProjectBytes, sealProjectBytes } from '../secrets/store.js';
import { bounceKind } from './bounce.js';
import { type NewMailEvent, addMailEvent, storedResponse } from './events.js';
import { lockQueue } from './lock.js';

/** Minutes from an attempt to the next, the last one again and again. */
const RETRY_MINUTES = [1, 5, 10, 20, 40, 60, 120, 240];
const LAST_RETRY_MINUTES = 240;
/** A delivery not made by then is a bounce. */
const GIVE_UP_HOURS = MAIL_LIMITS.giveUpHours;
const LEASE_MINUTES = 5;
/** A pool whose sender has not asked for this long is sent by the other. */
const SILENT_SECONDS = 120;
/** How stale `asked_at` may get, so that asking every second does not write every second. */
const ASKED_SECONDS = 20;

const sealedAs = (messageId: string): string => `mail/message/${messageId}`;

const macOf = (kek: KeyEncryptionKey, text: string): string => createHmac('sha256', kek.key).update(text).digest('hex').slice(0, 24);
const bounceMac = (kek: KeyEncryptionKey, deliveryId: string): string => macOf(kek, `openupstream/mail-bounce/v1/${deliveryId}`);
const tagMac = (kek: KeyEncryptionKey, messageId: string): string => macOf(kek, `openupstream/mail-message/v1/${messageId}`);

/** The id in `<id>.<MAC>` if the MAC is ours. */
const verified = (kek: KeyEncryptionKey, text: string, mac: (kek: KeyEncryptionKey, id: string) => string): string | undefined => {
    const [, id = '', given = ''] = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.([0-9a-f]{24})$/.exec(text.trim().toLowerCase()) ?? [];
    return id !== '' && timingSafeEqual(Buffer.from(given), Buffer.from(mac(kek, id))) ? id : undefined;
};

/** The delivery whose envelope sender has this local part. */
export const deliveryOfAddress = (kek: KeyEncryptionKey, local: string): string | undefined => verified(kek, local.replace(/^b-/i, ''), bounceMac);

/** The value of a Message's `X-Oup-Message` header: its id with a MAC, so that only who got the Message can name it in a complaint. */
export const messageTag = (kek: KeyEncryptionKey, messageId: string): string => `${messageId}.${tagMac(kek, messageId)}`;
export const messageOfTag = (kek: KeyEncryptionKey, tag: string): string | undefined => verified(kek, tag, tagMac);

/**
 * The envelope sender of a delivery, where its bounce notice comes back:
 * `b-<delivery id>.<MAC>`, 63 of the 64 characters a local part may have.
 * Lowercase, since some servers fold it.
 */
export const bounceAddress = (kek: KeyEncryptionKey, deliveryId: string, host: string): string =>
    `b-${deliveryId}.${bounceMac(kek, deliveryId)}@${host}`;

export interface QueuedMessage {
    /** A new one when not given. */
    readonly id?: string;
    readonly accountId: string;
    readonly projectId: string;
    readonly pool: MailPool;
    readonly mailDomainId: string;
    readonly bounceHost: string;
    readonly from: string;
    readonly subject: string;
    /** Each once. */
    readonly recipients: readonly string[];
    /** The finished, signed message. */
    readonly content: Buffer;
    /** The caller's key for this Message, and the hash of what it sent. */
    readonly idempotency?: { readonly key: string; readonly hash: Buffer };
}

/** Puts a signed Message in the queue, a delivery and an `accepted` event per recipient; answers its id. */
export async function enqueueMessage(client: pg.PoolClient, kek: KeyEncryptionKey, message: QueuedMessage): Promise<Result<string, SecretStoreError>> {
    const id = message.id ?? randomUUID();
    const sealed = await sealProjectBytes(client, kek, message.projectId, sealedAs(id), message.content);
    if (!sealed.ok) {
        return sealed;
    }
    await client.query(
        `insert into mail_messages (id, project_id, bounce_host, from_address, subject, size_bytes, sealed, idempotency_key, request_hash) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, message.projectId, message.bounceHost, message.from, message.subject, message.content.length, sealed.value, message.idempotency?.key ?? null, message.idempotency?.hash ?? null],
    );
    // What is billed too (usage/meter.ts), as it was accepted: whatever becomes of it, it stays.
    await client.query('insert into mail_message_accounts (message_id, account_id, project_id, mail_domain_id, recipients, size_bytes) values ($1, $2, $3, $4, $5, $6)', [
        id,
        message.accountId,
        message.projectId,
        message.mailDomainId,
        message.recipients.length,
        message.content.length,
    ]);
    await client.query(`insert into mail_deliveries (message_id, account_id, pool, recipient) select $1, $2, $3, unnest($4::text[])`, [
        id,
        message.accountId,
        message.pool,
        [...message.recipients],
    ]);
    for (const recipient of message.recipients) {
        await addMailEvent(client, { messageId: id, recipient, type: 'accepted' });
    }
    return ok(id);
}

interface EndedRow {
    message_id: string;
    recipient: string;
    state: string;
    last_code: number | null;
    last_status: string | null;
    last_response: string | null;
    last_host: string | null;
    encrypted: boolean | null;
}
const ENDED = 'message_id, recipient, state, last_code, last_status, last_response, last_host, encrypted';

/** What happened to a delivery, with the last answer there was. */
const eventOf = (row: EndedRow, what: Pick<NewMailEvent, 'type' | 'bounce'>): NewMailEvent => ({
    messageId: row.message_id,
    recipient: row.recipient,
    ...what,
    response: row.last_response,
    code: row.last_code,
    status: row.last_status,
    host: row.last_host,
    encrypted: row.encrypted,
});
/** Nobody took it in time. */
const EXPIRED = { type: 'bounced', bounce: 'expired' } as const;

/** Whether a `mail_deliveries` row is a paused Account's. */
const PAUSED = 'exists (select 1 from mail_accounts s where s.account_id = mail_deliveries.account_id and s.paused_at is not null)';

/** Deletes the bytes of those Messages none of whose deliveries is queued any more. */
export const dropContent = (client: pg.PoolClient, messageIds: readonly string[]) =>
    client.query(
        `update mail_messages m set sealed = null
         where m.id = any($1) and m.sealed is not null
           and not exists (select 1 from mail_deliveries d where d.message_id = m.id and d.state = 'queued')`,
        [[...messageIds]],
    );

/**
 * Leases up to `limit` deliveries for a pool's sender, in turns per
 * Account: the oldest ready one of every Account before the second of any.
 * The other pool's too while that one's sender is silent. A paused
 * Account's wait (decision 266), and are given up like any other.
 */
export async function leaseDeliveries(pool: pg.Pool, kek: KeyEncryptionKey, asking: { readonly pool: MailPool; readonly limit: number }): Promise<MailLease[]> {
    return inTransaction(
        pool,
        async (client) => {
            await lockQueue(client);
            await client.query(
                `insert into mail_senders (pool, asked_at) values ($1, now())
                 on conflict (pool) do update set asked_at = now() where mail_senders.asked_at < now() - make_interval(secs => $2)`,
                [asking.pool, ASKED_SECONDS],
            );
            const pools = await client.query<{ pool: MailPool }>(
                `select p.pool from unnest(array['main', 'probation']) p (pool)
                 where p.pool = $1
                    or not exists (select 1 from mail_senders s where s.pool = p.pool and s.asked_at > now() - make_interval(secs => $2))`,
                [asking.pool, SILENT_SECONDS],
            );
            const wanted = pools.rows.map((row) => row.pool);
            // Tried before and long past the end: only when no sender has reported on it since, so nothing is waited for.
            const expired = await client.query<EndedRow>(
                `update mail_deliveries set state = 'bounced', ended_at = now(), lease_id = null,
                     last_response = coalesce(last_response, case when ${PAUSED} then 'held while the Account''s sending was paused' else 'not delivered in time' end)
                 where state = 'queued' and pool = any($1) and (attempts > 0 or ${PAUSED}) and next_attempt_at <= now()
                   and created_at < now() - make_interval(hours => $2)
                 returning ${ENDED}`,
                [wanted, GIVE_UP_HOURS + 1],
            );
            if (expired.rows.length > 0) {
                for (const row of expired.rows) {
                    await addMailEvent(client, eventOf(row, EXPIRED));
                }
                await dropContent(client, expired.rows.map((row) => row.message_id));
            }
            const leased = await client.query<{
                id: string;
                lease_id: string;
                message_id: string;
                recipient: string;
                attempts: number;
                bounce_host: string;
                size_bytes: number;
            }>(
                `with turns as (
                     select d.id, row_number() over (partition by a.account_id order by d.next_attempt_at, d.id) as turn, d.next_attempt_at
                     from (select distinct account_id from mail_deliveries where state = 'queued' and next_attempt_at <= now() and not ${PAUSED}) a
                     cross join lateral (
                         select id, next_attempt_at from mail_deliveries
                         where account_id = a.account_id and state = 'queued' and next_attempt_at <= now() and pool = any($1)
                         order by next_attempt_at, id limit $2
                     ) d
                 ), chosen as (
                     select id, turn, next_attempt_at from turns order by turn, next_attempt_at, id limit $2
                 ), leased as (
                     update mail_deliveries d set
                         lease_id = gen_random_uuid(),
                         attempts = d.attempts + 1,
                         next_attempt_at = now() + make_interval(mins => greatest($3, coalesce(($4::int[])[d.attempts + 1], $5)))
                     from chosen where d.id = chosen.id
                     returning d.id, d.lease_id, d.message_id, d.recipient, d.attempts, chosen.turn, chosen.next_attempt_at as ready_at
                 )
                 select l.id, l.lease_id, l.message_id, l.recipient, l.attempts, m.bounce_host, m.size_bytes
                 from leased l join mail_messages m on m.id = l.message_id
                 order by l.turn, l.ready_at, l.id`,
                [wanted, asking.limit, LEASE_MINUTES, RETRY_MINUTES, LAST_RETRY_MINUTES],
            );
            return leased.rows.map((row) => ({
                deliveryId: row.id,
                leaseId: row.lease_id,
                messageId: row.message_id,
                recipient: row.recipient,
                envelopeFrom: bounceAddress(kek, row.id, row.bounce_host),
                sizeBytes: row.size_bytes,
                attempt: row.attempts,
            }));
        },
        () => true,
    );
}

/** The signed bytes of a Message that has a leased delivery; undefined for any other. */
export async function leasedContent(pool: pg.Pool, kek: KeyEncryptionKey, messageId: string): Promise<Result<Buffer | undefined, SecretStoreError>> {
    const { rows } = await pool.query<{ project_id: string; sealed: Buffer }>(
        `select project_id, sealed from mail_messages m
         where id = $1 and sealed is not null
           and exists (select 1 from mail_deliveries d where d.message_id = m.id and d.state = 'queued' and d.lease_id is not null)`,
        [messageId],
    );
    const row = rows[0];
    return row === undefined ? ok(undefined) : openProjectBytes(pool, kek, row.project_id, sealedAs(messageId), row.sealed);
}

/**
 * Records what the sender reports. `delivered` and `bounced` end a delivery
 * whoever holds its lease now, since they are facts; `deferred` and
 * `postponed` count only from the lease that holds it. A report repeated
 * after a lost answer changes nothing.
 */
export async function recordOutcomes(pool: pg.Pool, outcomes: readonly MailOutcome[]): Promise<void> {
    await inTransaction(
        pool,
        async (client) => {
            await lockQueue(client);
            for (const outcome of outcomes) {
                await recordOutcome(client, outcome);
            }
            const messages = await client.query<{ message_id: string }>('select distinct message_id from mail_deliveries where id = any($1)', [
                outcomes.map((outcome) => outcome.deliveryId),
            ]);
            await dropContent(client, messages.rows.map((row) => row.message_id));
        },
        () => true,
    );
}

async function recordOutcome(client: pg.PoolClient, outcome: MailOutcome): Promise<void> {
    if (outcome.result === 'postponed') {
        // Given back untried: no attempt. While its destination refuses us it still gives up in time.
        const { rows } = await client.query<EndedRow>(
            `update mail_deliveries set
                 state = case when $4 and created_at < now() - make_interval(hours => $5) then 'bounced' else 'queued' end,
                 ended_at = case when $4 and created_at < now() - make_interval(hours => $5) then now() end,
                 attempts = greatest(attempts - 1, 0),
                 next_attempt_at = now() + make_interval(secs => $3),
                 last_response = case when $4 then coalesce(last_response, 'the destination accepts no mail from us now') else last_response end,
                 lease_id = null
             where id = $1 and lease_id = $2 and state = 'queued'
             returning ${ENDED}`,
            [outcome.deliveryId, outcome.leaseId, outcome.seconds, outcome.refused, GIVE_UP_HOURS],
        );
        // Given back, nothing has happened to the Message.
        for (const row of rows.filter((ended) => ended.state === 'bounced')) {
            await addMailEvent(client, eventOf(row, EXPIRED));
        }
        return;
    }
    const answer = [
        outcome.code ?? null,
        outcome.status ?? null,
        storedResponse(outcome.response),
        outcome.host ?? null,
        outcome.encrypted ?? null,
    ];
    if (outcome.result === 'deferred') {
        // The last attempt is made at the end, not after it.
        const { rows } = await client.query<EndedRow>(
            `update mail_deliveries set
                 state = case when created_at < now() - make_interval(hours => $8) then 'bounced' else 'queued' end,
                 ended_at = case when created_at < now() - make_interval(hours => $8) then now() end,
                 next_attempt_at = least(
                     now() + make_interval(mins => coalesce(($9::int[])[attempts], $10)),
                     greatest(created_at + make_interval(hours => $8), now() + interval '1 minute')),
                 lease_id = null,
                 last_code = $3, last_status = $4, last_response = $5, last_host = $6, encrypted = $7
             where id = $1 and lease_id = $2 and state = 'queued'
             returning ${ENDED}`,
            [outcome.deliveryId, outcome.leaseId, ...answer, GIVE_UP_HOURS, RETRY_MINUTES, LAST_RETRY_MINUTES],
        );
        for (const row of rows) {
            await addMailEvent(client, eventOf(row, row.state === 'bounced' ? EXPIRED : { type: 'deferred' }));
        }
        return;
    }
    const { rows } = await client.query<EndedRow>(
        `update mail_deliveries set
             state = $2, ended_at = now(), lease_id = null,
             last_code = $3, last_status = $4, last_response = $5, last_host = $6, encrypted = $7
         where id = $1 and state = 'queued'
         returning ${ENDED}`,
        [outcome.deliveryId, outcome.result, ...answer],
    );
    for (const row of rows) {
        await addMailEvent(client, eventOf(row, outcome.result === 'bounced' ? { type: 'bounced', bounce: bounceKind(outcome) } : { type: 'delivered' }));
    }
}
