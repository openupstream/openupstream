/**
 * Delivery events and the Suppression list (ARCHITECTURE.md, "Mail";
 * decisions 250 and 265): what is recorded, listed and purged. An event of
 * a Project with a webhook is queued for it in the same statement.
 */
import { MAIL_LIMITS, type MailBounceKind, type MailEvent, type MailEventType, type MailSuppression } from '@openupstream/sdk';
import type pg from 'pg';
import type { Db } from '../secrets/store.js';
import { countOutcome } from './standing.js';

/** What a server's answer may take in the Database. */
const MAX_RESPONSE_LENGTH = 1000;

/** Postgres's text holds no NUL, which a server's answer might. */
export const storedResponse = (response: string): string => response.replaceAll('\0', '').slice(0, MAX_RESPONSE_LENGTH);

export interface NewMailEvent {
    readonly messageId: string;
    readonly recipient: string | null;
    readonly type: MailEventType;
    readonly bounce?: MailBounceKind;
    readonly response?: string | null;
    readonly code?: number | null;
    readonly status?: string | null;
    readonly host?: string | null;
    readonly encrypted?: boolean | null;
}

/** Records an event, for the webhook too; a bounce for a missing address and a complaint put it on the Suppression list. Counted for the Account's standing. */
export async function addMailEvent(client: pg.PoolClient, event: NewMailEvent): Promise<void> {
    // One complaint per Message counts: who got one with several recipients can complain in the others' names.
    const again =
        event.type === 'complained' && (await client.query("select 1 from mail_events where message_id = $1 and type = 'complained' limit 1", [event.messageId])).rowCount !== 0;
    await client.query(
        `with event as (
             insert into mail_events (project_id, message_id, recipient, type, bounce, response, code, status, host, encrypted)
             select project_id, id, $2, $3, $4, $5, $6, $7, $8, $9 from mail_messages where id = $1
             returning id, project_id
         )
         insert into mail_webhook_events (event_id, project_id)
         select event.id, w.project_id from event join mail_webhooks w on w.project_id = event.project_id for key share of w`,
        [
            event.messageId,
            event.recipient,
            event.type,
            event.bounce ?? null,
            event.response == null ? null : storedResponse(event.response),
            event.code ?? null,
            event.status ?? null,
            event.host ?? null,
            event.encrypted ?? null,
        ],
    );
    if (event.recipient !== null && (event.type === 'complained' || event.bounce === 'address')) {
        await client.query(
            `insert into mail_suppressions (project_id, address, reason) select project_id, lower($2), $3 from mail_messages where id = $1
             on conflict (project_id, address) do nothing`,
            [event.messageId, event.recipient, event.type === 'complained' ? 'complained' : 'bounced'],
        );
    }
    if (event.type === 'bounced') {
        await countOutcome(client, event.messageId, event.bounce === 'address' ? 'no_address' : 'bounced');
    } else if (event.type === 'delivered' || (event.type === 'complained' && !again)) {
        await countOutcome(client, event.messageId, event.type);
    }
}

interface EventRow {
    id: string;
    happened_at: Date;
    message_id: string;
    type: MailEventType;
    from_address: string;
    recipient: string | null;
    bounce: MailBounceKind | null;
    response: string | null;
    code: number | null;
    status: string | null;
    host: string | null;
    encrypted: boolean | null;
}

/** Of `mail_events e join mail_messages m`; `toMailEvent` reads them. */
export const EVENT_COLUMNS = 'e.id, e.happened_at, e.message_id, e.type, m.from_address, e.recipient, e.bounce, e.response, e.code, e.status, e.host, e.encrypted';

export const toMailEvent = (row: EventRow): MailEvent => ({
    id: row.id,
    at: row.happened_at.toISOString(),
    messageId: row.message_id,
    type: row.type,
    from: row.from_address,
    recipient: row.recipient,
    bounce: row.bounce,
    response: row.response,
    code: row.code,
    status: row.status,
    host: row.host,
    encrypted: row.encrypted,
});

export interface MailEventQuery {
    readonly limit: number;
    /** Events before this one. */
    readonly before?: string | undefined;
    readonly messageId?: string | undefined;
    readonly recipient?: string | undefined;
    readonly type?: MailEventType | undefined;
}

/** The Project's Delivery events, newest first. */
export async function listMailEvents(db: Db, projectId: string, query: MailEventQuery): Promise<MailEvent[]> {
    const filters: readonly (readonly [string, unknown])[] = [
        ['e.id <', query.before],
        ['e.message_id =', query.messageId],
        ['lower(e.recipient) =', query.recipient?.toLowerCase()],
        ['e.type =', query.type],
    ];
    const given = filters.filter(([, value]) => value !== undefined);
    const { rows } = await db.query<EventRow>(
        `select ${EVENT_COLUMNS} from mail_events e join mail_messages m on m.id = e.message_id
         where e.project_id = $1 ${given.map(([filter], index) => `and ${filter} $${index + 3}`).join(' ')}
         order by e.id desc limit $2`,
        [projectId, query.limit, ...given.map(([, value]) => value)],
    );
    return rows.map(toMailEvent);
}

/** The Project's suppressed addresses, newest first. */
export async function listMailSuppressions(
    db: Db,
    projectId: string,
    query: { readonly limit: number; readonly before?: string | undefined; readonly address?: string | undefined },
): Promise<MailSuppression[]> {
    const { rows } = await db.query<{ id: string; address: string; reason: MailSuppression['reason']; created_at: Date }>(
        `select id, address, reason, created_at from mail_suppressions
         where project_id = $1 and ($3::bigint is null or id < $3) and ($4::text is null or address = lower($4))
         order by id desc limit $2`,
        [projectId, query.limit, query.before ?? null, query.address ?? null],
    );
    return rows.map((row) => ({ id: row.id, address: row.address, reason: row.reason, createdAt: row.created_at.toISOString() }));
}

export async function deleteMailSuppression(db: Db, projectId: string, address: string): Promise<boolean> {
    const deleted = await db.query('delete from mail_suppressions where project_id = $1 and address = lower($2)', [projectId, address]);
    return deleted.rowCount === 1;
}

/** Those of the recipients that are on the Project's Suppression list, as they were given. */
export async function suppressedAmong(db: Db, projectId: string, recipients: readonly string[]): Promise<string[]> {
    const { rows } = await db.query<{ address: string }>('select address from mail_suppressions where project_id = $1 and address = any($2)', [
        projectId,
        recipients.map((recipient) => recipient.toLowerCase()),
    ]);
    const suppressed = new Set(rows.map((row) => row.address));
    return recipients.filter((recipient) => suppressed.has(recipient.toLowerCase()));
}

/** Rows one delete statement of the purge takes, and statements per table and pass. */
const PURGE_BATCH = 10_000;
const PURGE_BATCHES = 20;

/**
 * Deletes Delivery events past their days, then the Messages that have none
 * left and nothing queued, with their deliveries: who was mailed is not
 * kept longer than what became of it. In batches, what is left with the
 * next pass. Answers how many events and Messages went.
 */
export async function purgeOldMail(db: Db, batch: number = PURGE_BATCH, batches: number = PURGE_BATCHES): Promise<{ readonly events: number; readonly messages: number }> {
    const inBatches = async (sql: string, done = 0, left = batches): Promise<number> => {
        const count = (await db.query(sql, [batch])).rowCount ?? 0;
        return count < batch || left <= 1 ? done + count : inBatches(sql, done + count, left - 1);
    };
    const events = await inBatches(
        `delete from mail_events where id in
             (select id from mail_events where happened_at < now() - interval '${MAIL_LIMITS.eventDays} days' order by happened_at limit $1)`,
    );
    const messages = await inBatches(
        `delete from mail_messages where id in
             (select m.id from mail_messages m
              where m.created_at < now() - interval '${MAIL_LIMITS.eventDays} days'
                and not exists (select 1 from mail_events e where e.message_id = m.id)
                and not exists (select 1 from mail_deliveries d where d.message_id = m.id and d.state = 'queued')
              order by m.created_at limit $1)`,
    );
    return { events, messages };
}
