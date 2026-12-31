/**
 * `oup mail`: the domains a Project sends e-mail from, and sending
 * (ARCHITECTURE.md, "Mail"). Pure, so it is tested without an API.
 */
import { MAIL_EVENT_TYPES, MAIL_LIMITS, type MailAttachment, type MailDomain, type MailDomainRecord, type MailEvent, type MailEventType, type MailMessageInput, type MailSending, type MailSuppression, type MailWebhook } from '@openupstream/sdk';
import { type Result, err, ok } from './result.js';

const when = (timestamp: string): string => `${timestamp.slice(0, 16).replace('T', ' ')} UTC`;

/** Whether a Mail domain may be sent from, and until when if its records are gone. */
export const mailDomainState = (mail: MailDomain): string =>
    mail.verification.state === 'pending'
        ? mail.verification.lostAt === null
            ? 'not verified'
            : `not verified since ${when(mail.verification.lostAt)}`
        : mail.verification.failingSince === null
          ? 'verified'
          : `verified, but its DKIM records are not found since ${when(mail.verification.failingSince)}`;

export const formatMailDomains = (domains: readonly MailDomain[]): string[] => domains.map((mail) => `${mail.domain.padEnd(48)} ${mailDomainState(mail)}`);

const FOUND: Record<MailDomainRecord['state'], string> = { unchecked: 'not checked yet', found: 'found', missing: 'not found', different: 'has another value' };

const PURPOSE: Record<MailDomainRecord['purpose'], string> = {
    dkim: 'required: signs your mail and proves the domain is yours',
    bounce: 'recommended: bounces come back at your domain, so SPF aligns',
    dmarc: 'recommended: tells recipients what to do with forged mail; a policy you have already is fine',
};

/** The DNS records, three lines each: what for, the record, what was found. */
export const formatMailRecords = (records: readonly MailDomainRecord[]): string[] =>
    records.flatMap((record, index) => [
        ...(record.purpose === records[index - 1]?.purpose ? [] : [`${record.purpose.toUpperCase()}, ${PURPOSE[record.purpose]}`]),
        `  ${record.type.padEnd(5)}  ${record.name}   ${record.value}   (${FOUND[record.state]})`,
    ]);

/** The Mail domain `domain` of the Project. */
export const mailDomainNamed = (domains: readonly MailDomain[], domain: string, project: string): Result<MailDomain, string> => {
    const found = domains.find((mail) => mail.domain === domain);
    return found === undefined ? err(`no Mail domain ${domain} in ${project}; oup mail domain list shows them`) : ok(found);
};

/** Which Services and Jobs may send from it. */
export const formatMailGrants = (mail: Pick<MailDomain, 'grants'>): string[] =>
    (mail.grants ?? []).length === 0
        ? ['GRANTS: none; Members and Account tokens can send, Services and Jobs need one (oup mail grant)']
        : [`GRANTS: ${(mail.grants ?? []).map((grant) => `${grant.holder} ${grant.name}`).join(', ')}`];

const BOUNCE: Record<NonNullable<MailEvent['bounce']>, string> = {
    address: 'no such address, now on the Suppression list',
    undeliverable: 'undeliverable',
    refused: 'refused for its content or the sender',
    expired: 'not delivered in time',
};

/** Control characters out of what a stranger's server wrote, which a terminal would obey. */
const printable = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim();

/** `oup mail log`, a line per event: when, what, whom, the Message, and what the server answered. */
export const formatMailEvents = (events: readonly MailEvent[]): string[] =>
    events.map((event) => {
        const why = [
            ...(event.bounce === null ? [] : [BOUNCE[event.bounce]]),
            ...(event.type === 'delivered' && event.encrypted === false ? ['not encrypted'] : []),
            ...(event.response === null ? [] : [printable(event.response)]),
        ].join(': ');
        return `${event.at.slice(0, 19).replace('T', ' ')}  ${event.type.padEnd(10)} ${(event.recipient ?? '(recipient not named)').padEnd(32)} ${event.messageId}${why === '' ? '' : `  ${why}`}`;
    });

export const formatMailSuppressions = (entries: readonly MailSuppression[]): string[] =>
    entries.map((entry) => `${entry.address.padEnd(48)} ${entry.reason.padEnd(10)} ${when(entry.createdAt)}`);

const PAUSED: Record<NonNullable<MailSending['paused']>['reason'], string> = {
    bounces: 'too many Messages went to addresses that do not exist (oup mail log --type bounced)',
    complaints: 'too many recipients reported Messages as spam (oup mail log --type complained)',
    admin: 'by the platform',
};

/** Whether and how much the Account may send. */
export const formatMailSending = (sending: MailSending, account: string): string[] => [
    sending.paused === null
        ? `${account} may send.`
        : `${account} is paused since ${when(sending.paused.at)}: ${PAUSED[sending.paused.reason]}. Messages are refused, those accepted wait; contact support to have it lifted.`,
    `  ${sending.acceptedLast24h} of ${sending.sendLimit} recipients in the last 24 hours, all of the Account's Projects together`,
    ...(sending.probation
        ? [`  on probation: the limit is ${MAIL_LIMITS.sendLimit} after ${MAIL_LIMITS.probation.days} days and ${MAIL_LIMITS.probation.delivered} delivered with few bounces and complaints`]
        : []),
];

/** Where events go, and whether they arrive. */
export const formatMailWebhook = (webhook: MailWebhook): string[] => [
    webhook.url,
    webhook.failingSince === null
        ? webhook.lastSuccessAt === null
            ? '  not called yet'
            : `  works; last event taken ${when(webhook.lastSuccessAt)}`
        : `  fails since ${when(webhook.failingSince)}: ${webhook.lastError ?? 'unknown'}`,
    ...(webhook.waiting === 0 ? [] : [`  ${webhook.waiting} events wait${webhook.failingSince === null ? '' : `, each ${MAIL_LIMITS.webhookHoldHours} hours at most; oup mail log has them all`}`]),
    ...(webhook.secret === undefined ? [] : [`  Its secret, shown this once: ${webhook.secret}`, '  Check the signature of every call with it (standardwebhooks.com has libraries).']),
];

export interface MailLogOptions {
    readonly limit?: string | undefined;
    readonly message?: string | undefined;
    readonly recipient?: string | undefined;
    readonly type?: string | undefined;
}

/** What `oup mail log` asks for. */
export const mailLogQuery = (options: MailLogOptions): Result<{ limit?: number; messageId?: string; recipient?: string; type?: MailEventType }, string> => {
    const limit = options.limit === undefined ? undefined : /^\d{1,4}$/.test(options.limit) ? Number(options.limit) : 0;
    if (limit !== undefined && (limit < 1 || limit > MAIL_LIMITS.maxListed)) {
        return err(`--limit is a number from 1 to ${MAIL_LIMITS.maxListed}`);
    }
    const type = MAIL_EVENT_TYPES.find((name) => name === options.type);
    if (options.type !== undefined && type === undefined) {
        return err(`--type is one of ${MAIL_EVENT_TYPES.join(', ')}`);
    }
    return ok({
        ...(limit === undefined ? {} : { limit }),
        ...(options.message === undefined ? {} : { messageId: options.message }),
        ...(options.recipient === undefined ? {} : { recipient: options.recipient }),
        ...(type === undefined ? {} : { type }),
    });
};

/** The Message `oup mail send` was asked for; what was not given is left out. */
export const mailMessage = (given: {
    readonly from: string;
    readonly to: string[];
    readonly cc?: string[] | undefined;
    readonly bcc?: string[] | undefined;
    readonly replyTo?: string[] | undefined;
    readonly subject: string;
    readonly text?: string | undefined;
    readonly html?: string | undefined;
    readonly attachments: MailAttachment[];
}): MailMessageInput => ({
    from: given.from,
    to: given.to,
    ...(given.cc === undefined ? {} : { cc: given.cc }),
    ...(given.bcc === undefined ? {} : { bcc: given.bcc }),
    ...(given.replyTo === undefined ? {} : { replyTo: given.replyTo }),
    subject: given.subject,
    ...(given.text === undefined ? {} : { text: given.text }),
    ...(given.html === undefined ? {} : { html: given.html }),
    ...(given.attachments.length === 0 ? {} : { attachments: given.attachments }),
});
