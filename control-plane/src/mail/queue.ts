/**
 * Mail's queue (ARCHITECTURE.md, "Mail"; decisions 248, 249 and 258): what
 * the sender leases through the internal API and the outcomes it reports.
 *
 * A lease counts as an attempt when it is given, not when its outcome is
 * reported, and moves the delivery's next attempt to its own end: a sender
 * that dies, or a Message that kills it, costs that delivery an attempt
 * and never blocks the queue.
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { MailLease, MailOutcome, MailPool } from '@openupstream/sdk';
import type pg from 'pg';
import { inTransaction } from '../db/transaction.js';
import { type Result, ok } from '../result.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { type SecretStoreError, openProjectBytes, sealProjectBytes } from '../secrets/store.js';

/** Minutes from an attempt to the next, the last one again and again. */
const RETRY_MINUTES = [1, 5, 10, 20, 40, 60, 120, 240];
const LAST_RETRY_MINUTES = 240;
/** A delivery not made by then is a bounce. */
const GIVE_UP_HOURS = 72;
const LEASE_MINUTES = 5;
/** A pool whose sender has not asked for this long is sent by the other. */
const SILENT_SECONDS = 120;
/** How stale `asked_at` may get, so that asking every second does not write every second. */
const ASKED_SECONDS = 20;
const MAX_RESPONSE_LENGTH = 1000;

const sealedAs = (messageId: string): string => `mail/message/${messageId}`;

/** Leasing and reporting one at a time: they are short, and two senders may ask for the same pool. */
const lockQueue = (client: pg.PoolClient) => client.query("select pg_advisory_xact_lock(hashtextextended('mail-queue', 0))");

/**
 * The envelope sender of a delivery, where its bounce notice comes back:
 * `b-<delivery id>.<MAC>`, 63 of the 64 characters a local part may have.
 * Lowercase, since some servers fold it.
 */
export const bounceAddress = (kek: KeyEncryptionKey, deliveryId: string, host: string): string =>
    `b-${deliveryId}.${createHmac('sha256', kek.key).update(`openupstream/mail-bounce/v1/${deliveryId}`).digest('hex').slice(0, 24)}@${host}`;

export interface QueuedMessage {
    /** A new one when not given. */
    readonly id?: string;
    readonly accountId: string;
    readonly projectId: string;
    readonly pool: MailPool;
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

/** Puts a signed Message in the queue, a delivery per recipient; answers its id. */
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
    await client.query(`insert into mail_deliveries (message_id, account_id, pool, recipient) select $1, $2, $3, unnest($4::text[])`, [
        id,
        message.accountId,
        message.pool,
        [...message.recipients],
    ]);
    return ok(id);
}

/** Deletes the bytes of those Messages none of whose deliveries is queued any more. */
const dropContent = (client: pg.PoolClient, messageIds: readonly string[]) =>
    client.query(
        `update mail_messages m set sealed = null
         where m.id = any($1) and m.sealed is not null
           and not exists (select 1 from mail_deliveries d where d.message_id = m.id and d.state = 'queued')`,
        [[...messageIds]],
    );

/**
 * Leases up to `limit` deliveries for a pool's sender, in turns per
 * Account: the oldest ready one of every Account before the second of any.
 * The other pool's too while that one's sender is silent.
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
            const expired = await client.query<{ message_id: string }>(
                `update mail_deliveries set state = 'bounced', ended_at = now(), lease_id = null, last_response = coalesce(last_response, 'not delivered in time')
                 where state = 'queued' and pool = any($1) and attempts > 0 and next_attempt_at <= now()
                   and created_at < now() - make_interval(hours => $2)
                 returning message_id`,
                [wanted, GIVE_UP_HOURS + 1],
            );
            if (expired.rows.length > 0) {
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
                     from (select distinct account_id from mail_deliveries where state = 'queued' and next_attempt_at <= now()) a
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
        await client.query(
            `update mail_deliveries set
                 state = case when $4 and created_at < now() - make_interval(hours => $5) then 'bounced' else 'queued' end,
                 ended_at = case when $4 and created_at < now() - make_interval(hours => $5) then now() end,
                 attempts = greatest(attempts - 1, 0),
                 next_attempt_at = now() + make_interval(secs => $3),
                 last_response = case when $4 then coalesce(last_response, 'the destination accepts no mail from us now') else last_response end,
                 lease_id = null
             where id = $1 and lease_id = $2 and state = 'queued'`,
            [outcome.deliveryId, outcome.leaseId, outcome.seconds, outcome.refused, GIVE_UP_HOURS],
        );
        return;
    }
    const answer = [
        outcome.code ?? null,
        outcome.status ?? null,
        // Postgres's text holds no NUL, which a server's answer might.
        outcome.response.replaceAll('\0', '').slice(0, MAX_RESPONSE_LENGTH),
        outcome.host ?? null,
        outcome.encrypted ?? null,
    ];
    if (outcome.result === 'deferred') {
        // The last attempt is made at the end, not after it.
        await client.query(
            `update mail_deliveries set
                 state = case when created_at < now() - make_interval(hours => $8) then 'bounced' else 'queued' end,
                 ended_at = case when created_at < now() - make_interval(hours => $8) then now() end,
                 next_attempt_at = least(
                     now() + make_interval(mins => coalesce(($9::int[])[attempts], $10)),
                     greatest(created_at + make_interval(hours => $8), now() + interval '1 minute')),
                 lease_id = null,
                 last_code = $3, last_status = $4, last_response = $5, last_host = $6, encrypted = $7
             where id = $1 and lease_id = $2 and state = 'queued'`,
            [outcome.deliveryId, outcome.leaseId, ...answer, GIVE_UP_HOURS, RETRY_MINUTES, LAST_RETRY_MINUTES],
        );
        return;
    }
    await client.query(
        `update mail_deliveries set
             state = $2, ended_at = now(), lease_id = null,
             last_code = $3, last_status = $4, last_response = $5, last_host = $6, encrypted = $7
         where id = $1 and state = 'queued'`,
        [outcome.deliveryId, outcome.result, ...answer],
    );
}
