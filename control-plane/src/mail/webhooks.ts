/**
 * A Project's webhook for Delivery events (ARCHITECTURE.md, "Mail";
 * decision 263): its settings, and which event is sent to it when.
 *
 * A webhook that fails is offline as a whole: its events wait and one call
 * at a time tests it, after 5 seconds, 1, 5 and 30 minutes and then every
 * hour. The test takes the event that was tried least recently, so that one
 * the receiver cannot digest does not keep the others back. An event that
 * fails again although others were taken since is that event's own fault: it
 * is retried by itself, 8 times. An event waits at most 72 hours.
 */
import { randomBytes } from 'node:crypto';
import { MAIL_LIMITS, type MailEvent, type MailWebhook } from '@openupstream/sdk';
import type pg from 'pg';
import { inTransaction } from '../db/transaction.js';
import { type Result, ok } from '../result.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { type Db, type SecretStoreError, openProjectValue, sealProjectValue } from '../secrets/store.js';
import { EVENT_COLUMNS, toMailEvent } from './events.js';

/** Seconds from one failed call to the next, the last one again and again. */
const RETRY_SECONDS = [5, 60, 300, 1800];
const LAST_RETRY_SECONDS = 3600;
const MAX_REFUSALS = 8;
/** Longer than a call can take (./webhook-call.ts). */
const LEASE_SECONDS = 60;
/** Calls on their way to one webhook that works. */
const CALLS_PER_WEBHOOK = 4;

const SEALED_AS = 'mail/webhook';

/** As Standard Webhooks has them: 32 random bytes. */
const newSecret = (): string => `whsec_${randomBytes(32).toString('base64')}`;

interface WebhookRow {
    url: string;
    created_at: Date;
    last_success_at: Date | null;
    failing_since: Date | null;
    last_error: string | null;
    waiting: number;
}

const toWebhook = (row: WebhookRow): MailWebhook => ({
    url: row.url,
    createdAt: row.created_at.toISOString(),
    lastSuccessAt: row.last_success_at?.toISOString() ?? null,
    failingSince: row.failing_since?.toISOString() ?? null,
    lastError: row.last_error,
    waiting: row.waiting,
});

export async function getMailWebhook(db: Db, projectId: string): Promise<MailWebhook | undefined> {
    const { rows } = await db.query<WebhookRow>(
        `select url, created_at, last_success_at, failing_since, last_error,
                (select count(*)::int from mail_webhook_events e where e.project_id = w.project_id) as waiting
         from mail_webhooks w where project_id = $1`,
        [projectId],
    );
    return rows.map(toWebhook)[0];
}

/** Sets the webhook or its URL; the secret is answered when it is new. A changed URL is tried at once. */
export async function putMailWebhook(pool: pg.Pool, kek: KeyEncryptionKey, projectId: string, url: string): Promise<Result<MailWebhook | undefined, SecretStoreError>> {
    return inTransaction(
        pool,
        async (client): Promise<Result<MailWebhook | undefined, SecretStoreError>> => {
            const project = await client.query('select 1 from projects where id = $1 and deleted_at is null for no key update', [projectId]);
            if (project.rowCount !== 1) {
                return ok(undefined);
            }
            const changed = await client.query(
                `update mail_webhooks set url = $2, failures = 0, failing_since = null, last_error = null, next_call_at = now() where project_id = $1`,
                [projectId, url],
            );
            if (changed.rowCount === 1) {
                return ok(await getMailWebhook(client, projectId));
            }
            const secret = newSecret();
            const sealed = await sealProjectValue(client, kek, projectId, SEALED_AS, secret);
            if (!sealed.ok) {
                return sealed;
            }
            await client.query('insert into mail_webhooks (project_id, url, secret) values ($1, $2, $3)', [projectId, url, sealed.value]);
            const webhook = await getMailWebhook(client, projectId);
            return ok(webhook === undefined ? undefined : { ...webhook, secret });
        },
        (result) => result.ok,
    );
}

/** A new secret; the one it replaces signs beside it for a day. */
export async function rotateMailWebhookSecret(db: Db, kek: KeyEncryptionKey, projectId: string): Promise<Result<MailWebhook | undefined, SecretStoreError>> {
    const before = await getMailWebhook(db, projectId);
    if (before === undefined) {
        return ok(undefined);
    }
    const secret = newSecret();
    const sealed = await sealProjectValue(db, kek, projectId, SEALED_AS, secret);
    if (!sealed.ok) {
        return sealed;
    }
    await db.query('update mail_webhooks set old_secret = secret, old_secret_until = now() + make_interval(hours => $3), secret = $2 where project_id = $1', [
        projectId,
        sealed.value,
        MAIL_LIMITS.webhookSecretOverlapHours,
    ]);
    return ok({ ...before, secret });
}

/** With the events that wait for it, which stay in the log. */
export async function deleteMailWebhook(db: Db, projectId: string): Promise<boolean> {
    return (await db.query('delete from mail_webhooks where project_id = $1', [projectId])).rowCount === 1;
}

/** A call to make now. */
export interface WebhookCall {
    readonly projectId: string;
    readonly url: string;
    /** The one in use first, then the one it replaced within the last day. */
    readonly secrets: readonly string[];
    readonly event: MailEvent;
}

/**
 * Takes up to `limit` calls, in turns per webhook: a few at a time of one
 * that works, one of one that fails. Events that waited too long go first.
 */
export async function takeWebhookCalls(pool: pg.Pool, kek: KeyEncryptionKey, limit: number): Promise<readonly WebhookCall[]> {
    const taken = await inTransaction(
        pool,
        async (client) => {
            await client.query("select pg_advisory_xact_lock(hashtextextended('mail-webhooks', 0))");
            await client.query(
                `delete from mail_webhook_events where created_at < now() - make_interval(hours => $1) and (leased_until is null or leased_until < now())`,
                [MAIL_LIMITS.webhookHoldHours],
            );
            const { rows } = await client.query<Parameters<typeof toMailEvent>[0] & { project_id: string; url: string; secret: Buffer; old_secret: Buffer | null }>(
                `with chosen as (
                     select q.event_id from mail_webhooks w
                     cross join lateral (
                         select count(*) as n from mail_webhook_events c where c.project_id = w.project_id and c.leased_until > now()
                     ) calls
                     cross join lateral (
                         select event_id, row_number() over (order by failed_at nulls first, event_id) as turn from mail_webhook_events
                         where project_id = w.project_id and next_attempt_at <= now() and (leased_until is null or leased_until < now())
                         order by failed_at nulls first, event_id
                         limit greatest(0, case when w.failures = 0 then $2 else 1 end - calls.n)
                     ) q
                     where w.next_call_at <= now()
                     order by q.turn, q.event_id limit $1
                 ), leased as (
                     update mail_webhook_events q set leased_until = now() + make_interval(secs => $3)
                     from chosen where q.event_id = chosen.event_id returning q.event_id, q.project_id
                 )
                 select ${EVENT_COLUMNS}, l.project_id, w.url, w.secret, case when w.old_secret_until > now() then w.old_secret end as old_secret
                 from leased l join mail_events e on e.id = l.event_id join mail_messages m on m.id = e.message_id join mail_webhooks w on w.project_id = l.project_id
                 order by e.id`,
                [limit, CALLS_PER_WEBHOOK, LEASE_SECONDS],
            );
            return rows;
        },
        () => true,
    );
    return Promise.all(
        taken.map(async (row): Promise<WebhookCall> => {
            const sealed = [row.secret, ...(row.old_secret === null ? [] : [row.old_secret])];
            const opened = await Promise.all(sealed.map((secret) => openProjectValue(pool, kek, row.project_id, SEALED_AS, secret)));
            const secrets = opened.flatMap((secret) => (secret.ok ? [secret.value] : []));
            return { projectId: row.project_id, url: row.url, secrets, event: toMailEvent(row) };
        }),
    );
}

/** Records what became of a call; the error is shown to the Project's Members. */
export async function recordWebhookCall(pool: pg.Pool, call: Pick<WebhookCall, 'projectId' | 'url' | 'event'>, result: Result<void, string>): Promise<void> {
    await inTransaction(
        pool,
        async (client) => {
            // A result of the URL before a change says nothing about the one now.
            const { rows } = await client.query('select 1 from mail_webhooks where project_id = $1 and url = $2 for update', [
                call.projectId,
                call.url,
            ]);
            const current = rows.length === 1;
            if (result.ok) {
                await client.query('delete from mail_webhook_events where event_id = $1', [call.event.id]);
                if (current) {
                    await client.query(
                        'update mail_webhooks set last_success_at = clock_timestamp(), failures = 0, failing_since = null, last_error = null, next_call_at = now() where project_id = $1',
                        [call.projectId],
                    );
                }
                return;
            }
            if (!current) {
                await client.query('update mail_webhook_events set leased_until = null where event_id = $1', [call.event.id]);
                return;
            }
            const failed = await client.query<{ refused: boolean }>(
                `update mail_webhook_events q set
                     leased_until = null,
                     failed_at = clock_timestamp(),
                     refusals = q.refusals + own.refused::int,
                     next_attempt_at = case when own.refused then now() + make_interval(secs => coalesce(($2::int[])[q.refusals + 1], $3)) else q.next_attempt_at end
                 from (
                     select e.event_id, coalesce(e.failed_at < w.last_success_at, false) as refused
                     from mail_webhook_events e join mail_webhooks w on w.project_id = e.project_id where e.event_id = $1
                 ) own
                 where q.event_id = own.event_id returning own.refused`,
                [call.event.id, RETRY_SECONDS, LAST_RETRY_SECONDS],
            );
            if (failed.rows[0]?.refused === true) {
                await client.query('delete from mail_webhook_events where event_id = $1 and refusals >= $2', [call.event.id, MAX_REFUSALS]);
                return;
            }
            // Of calls that fail together the first counts: the others found the same.
            await client.query(
                `update mail_webhooks set
                     failures = failures + 1, failing_since = coalesce(failing_since, now()), last_error = $2,
                     next_call_at = now() + make_interval(secs => coalesce(($3::int[])[failures + 1], $4))
                 where project_id = $1 and next_call_at <= now()`,
                [call.projectId, result.error, RETRY_SECONDS, LAST_RETRY_SECONDS],
            );
        },
        () => true,
    );
}
