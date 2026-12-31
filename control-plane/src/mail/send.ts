/**
 * Sending (ARCHITECTURE.md, "Mail"; decisions 242 and 262): what the public
 * API's `POST …/mail/messages` and the mail API for Services and Jobs do
 * with a Message. Both answer what `sendMessage` returns.
 */
import { createHash, randomUUID } from 'node:crypto';
import { MAIL_LIMITS, type MailMessage } from '@openupstream/sdk';
import type pg from 'pg';
import { inTransaction } from '../db/transaction.js';
import type { KeyCaller } from '../keys/store.js';
import { type Result, err, ok } from '../result.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { dkimSigningKey } from './keys.js';
import { type Message, buildMessage, domainOf, parseMessage, recipientsOf } from './message.js';
import { suppressedAmong } from './events.js';
import { enqueueMessage, messageTag } from './queue.js';
import { bounceHost } from './records.js';
import { sendRefusal, takeFromLimit } from './standing.js';

export interface MailSending {
    readonly pool: pg.Pool;
    readonly kek: KeyEncryptionKey;
    /** `MAIL_HOST_DOMAIN`. */
    readonly hostDomain: string;
}

export type SendReply =
    | { readonly status: 202; readonly body: MailMessage }
    | { readonly status: 400 | 403 | 404 | 409 | 413 | 422 | 429; readonly body: { readonly error: string; readonly issues?: readonly { readonly path: string; readonly message: string }[] } };

const refuse = (status: 400 | 403 | 404 | 409 | 413 | 422 | 429, error: string): SendReply => ({ status, body: { error } });

interface SendingDomain {
    readonly id: string;
    readonly accountId: string;
    readonly bounceHost: string;
}

/** Whether the Project, or a Service or Job of it, may send from the domain. */
async function sendingDomain(sending: MailSending, projectId: string, caller: KeyCaller | undefined, domain: string): Promise<Result<SendingDomain, string>> {
    const { rows } = await sending.pool.query<{ id: string; account_id: string; verified: boolean; bounce_label: string; bounce_state: string | null; granted: boolean }>(
        `select m.id, p.account_id, m.verified_at is not null as verified, m.bounce_label, m.bounce_state,
                exists (select 1 from mail_grants mg where mg.mail_domain_id = m.id and $3::uuid in (mg.service_id, mg.job_id)) as granted
         from mail_domains m join projects p on p.id = m.project_id where m.project_id = $1 and m.domain = $2`,
        [projectId, domain, caller?.id ?? null],
    );
    const row = rows[0];
    if (caller !== undefined && row?.granted !== true) {
        return err(`this ${caller.holder === 'service' ? 'Service' : 'Job'} has no grant on a Mail domain ${domain} (oup mail grant)`);
    }
    if (row === undefined) {
        return err(`${domain} is no Mail domain of this Project; add it first (oup mail domain add ${domain})`);
    }
    return row.verified
        ? ok({ id: row.id, accountId: row.account_id, bounceHost: row.bounce_state === 'found' ? `${row.bounce_label}.${domain}` : bounceHost(sending.hostDomain) })
        : err(`the Mail domain ${domain} is not verified: its DKIM records are not found`);
}

/** The Message an idempotency key stands for already. */
type Earlier = { readonly id: string; readonly same: boolean };

async function earlierMessage(client: pg.PoolClient, projectId: string, key: string, hash: Buffer): Promise<Earlier | undefined> {
    // Two calls with one key come one after the other; the second finds the first's Message.
    await client.query(`select pg_advisory_xact_lock(hashtextextended('mail-idempotency:' || $1 || ':' || $2, 0))`, [projectId, key]);
    await client.query(
        `update mail_messages set idempotency_key = null, request_hash = null
         where project_id = $1 and idempotency_key = $2 and created_at < now() - make_interval(hours => $3)`,
        [projectId, key, MAIL_LIMITS.idempotencyHours],
    );
    const { rows } = await client.query<{ id: string; request_hash: Buffer }>('select id, request_hash from mail_messages where project_id = $1 and idempotency_key = $2', [projectId, key]);
    return rows.map((row) => ({ id: row.id, same: row.request_hash.equals(hash) }))[0];
}

const answerEarlier = (earlier: Earlier): SendReply =>
    earlier.same ? { status: 202, body: { id: earlier.id } } : refuse(409, 'this idempotency key was used for another Message within the last 24 hours');

/** What tells two calls with one idempotency key apart: the Message as it was read, whatever the order of its fields. */
const hashOf = (message: Message): Buffer =>
    createHash('sha256')
        .update(
            JSON.stringify([
                message.from, message.to, message.cc, message.bcc, message.replyTo, message.subject, message.text, message.html,
                Object.entries(message.headers ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)),
                message.attachments?.map((file) => [file.filename, file.contentType, file.contentId, createHash('sha256').update(file.content).digest('hex')]),
            ]),
        )
        .digest();

/** Checks, builds, signs and queues a Message; `caller` is the Service or Job that sends it, absent for a Member or an Account token. */
export async function sendMessage(sending: MailSending, projectId: string, caller: KeyCaller | undefined, body: unknown): Promise<SendReply> {
    const parsed = parseMessage(body);
    if (!parsed.ok) {
        const issues = parsed.error.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
        return { status: 400, body: { error: `invalid request: ${issues[0]?.path ?? ''}: ${issues[0]?.message ?? ''}`, issues } };
    }
    const message = parsed.value;
    const domain = await sendingDomain(sending, projectId, caller, domainOf(message.from.address));
    if (!domain.ok) {
        return refuse(403, domain.error);
    }
    const key = message.idempotencyKey;
    const hash = key === undefined ? undefined : hashOf(message);
    if (key !== undefined && hash !== undefined) {
        // Asked before the Message is built, and again when it is queued.
        const earlier = await inTransaction(sending.pool, (client) => earlierMessage(client, projectId, key, hash), () => true);
        if (earlier !== undefined) {
            return answerEarlier(earlier);
        }
    }
    // Before the work of building it; what counts is asked again below.
    const refused = await sendRefusal(sending.pool, domain.value.accountId, 1);
    if (refused !== undefined) {
        return refuse(refused.status, refused.error);
    }
    const signing = await dkimSigningKey(sending.pool, sending.kek);
    if (!signing.ok) {
        throw new Error(`cannot open the DKIM key: ${signing.error.kind}`);
    }
    const id = randomUUID();
    const content = await buildMessage(message, { id, tag: messageTag(sending.kek, id), date: new Date(), key: signing.value });
    if (content.length > MAIL_LIMITS.maxMessageBytes) {
        return refuse(413, `a Message has at most ${MAIL_LIMITS.maxMessageBytes} bytes (10 MiB) as it is sent, where an attachment is a third larger than its file; this one has ${content.length}`);
    }
    return inTransaction(
        sending.pool,
        async (client): Promise<SendReply> => {
            // Deleting the Project waits for this, then deletes the Message too.
            const project = await client.query<{ account_id: string }>('select account_id from projects where id = $1 and deleted_at is null for share', [projectId]);
            const accountId = project.rows[0]?.account_id;
            if (accountId === undefined) {
                return refuse(404, 'not found');
            }
            const earlier = key === undefined || hash === undefined ? undefined : await earlierMessage(client, projectId, key, hash);
            if (earlier !== undefined) {
                return answerEarlier(earlier);
            }
            const recipients = recipientsOf(message);
            const suppressed = await suppressedAmong(client, projectId, recipients);
            const left = recipients.filter((recipient) => !suppressed.includes(recipient));
            if (left.length === 0) {
                return refuse(422, `every recipient is on this Project's Suppression list: ${suppressed.join(', ')} (oup mail suppression list)`);
            }
            const taken = await takeFromLimit(client, accountId, left.length);
            if ('error' in taken) {
                return refuse(taken.status, taken.error);
            }
            const queued = await enqueueMessage(client, sending.kek, {
                id,
                accountId,
                projectId,
                pool: taken.pool,
                mailDomainId: domain.value.id,
                bounceHost: domain.value.bounceHost,
                from: message.from.address,
                subject: message.subject,
                recipients: left,
                content,
                ...(key === undefined || hash === undefined ? {} : { idempotency: { key, hash } }),
            });
            if (!queued.ok) {
                throw new Error(`cannot seal a Message: ${queued.error.kind}`);
            }
            return { status: 202, body: { id: queued.value, ...(suppressed.length === 0 ? {} : { suppressed }) } };
        },
        (reply) => reply.status === 202,
    );
}
