import { HOSTNAME, MAIL_LIMITS, type MailDomain, type MailDomainRecord, type MailHostReport } from '@openupstream/sdk';

/** Whether a Mail domain is verified, in words. */
export const mailDomainLabel = (mail: Pick<MailDomain, 'verification'>): string =>
    mail.verification.state === 'pending' ? (mail.verification.lostAt === null ? 'not verified yet' : 'no longer verified') : mail.verification.failingSince === null ? 'verified' : 'verified, records missing';

/** When a verified Mail domain whose DKIM records are gone stops being verified; undefined for any other. */
export const lostFrom = (mail: Pick<MailDomain, 'verification'>): Date | undefined =>
    mail.verification.state === 'verified' && mail.verification.failingSince !== null
        ? new Date(new Date(mail.verification.failingSince).getTime() + MAIL_LIMITS.graceHours * 3_600_000)
        : undefined;

export const recordStateLabel: Record<MailDomainRecord['state'] | MailHostReport['records'][number]['state'], string> = {
    unchecked: 'not checked yet',
    found: 'found',
    missing: 'not found',
    different: 'has another value',
    unknown: 'could not be looked up',
};

export const purposeLabel = (record: Pick<MailDomainRecord, 'purpose' | 'required'>): string =>
    `${{ dkim: 'DKIM', bounce: 'Bounces (SPF)', dmarc: 'DMARC' }[record.purpose]}, ${record.required ? 'required' : 'recommended'}`;

/** What is wrong with a new Mail domain; undefined when nothing is. */
export const mailDomainProblem = (domain: string, existing: readonly Pick<MailDomain, 'domain'>[]): string | undefined =>
    domain === ''
        ? 'Enter a domain.'
        : !HOSTNAME.test(domain)
          ? 'A domain of letters, digits and hyphens with at least one dot, e.g. example.com.'
          : existing.some((mail) => mail.domain === domain)
            ? `This Project has ${domain} already.`
            : undefined;
