/**
 * `oup mail`: the domains a Project sends e-mail from, and sending
 * (ARCHITECTURE.md, "Mail"). Pure, so it is tested without an API.
 */
import type { MailAttachment, MailDomain, MailDomainRecord, MailMessageInput } from '@openupstream/sdk';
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
