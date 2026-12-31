/**
 * `oup mail domain`: the domains a Project sends e-mail from
 * (ARCHITECTURE.md, "Mail"). Pure, so it is tested without an API.
 */
import type { MailDomain, MailDomainRecord } from '@openupstream/sdk';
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
