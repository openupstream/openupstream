import { HOSTNAME, MAIL_LIMITS, type MailAccount, type MailDomain, type MailDomainRecord, type MailEvent, type MailHostReport, type MailPauseReason, type MailWebhook } from '@openupstream/sdk';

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

const BOUNCED: Record<NonNullable<MailEvent['bounce']>, string> = {
    address: 'bounced: no such address',
    undeliverable: 'bounced',
    refused: 'bounced: refused',
    expired: 'bounced: not delivered in time',
};

export const mailEventLabel = (event: Pick<MailEvent, 'type' | 'bounce'>): string =>
    event.bounce !== null ? BOUNCED[event.bounce] : { accepted: 'accepted', delivered: 'delivered', deferred: 'deferred, tried again', bounced: 'bounced', complained: 'reported as spam' }[event.type];

/** Whether the webhook's calls arrive, in words. */
export const webhookLabel = (webhook: Pick<MailWebhook, 'failingSince' | 'lastSuccessAt'>): string =>
    webhook.failingSince !== null ? 'failing' : webhook.lastSuccessAt === null ? 'not called yet' : 'working';

/** What is wrong with a webhook's URL; undefined when nothing is. */
export const webhookProblem = (url: string): string | undefined =>
    !URL.canParse(url) || new URL(url).protocol !== 'https:' ? 'Enter an address that starts with https://, e.g. https://example.com/hooks/mail.' : undefined;

export const pauseLabel: Record<MailPauseReason, string> = {
    bounces: 'too many Messages went to addresses that do not exist',
    complaints: 'too many recipients reported Messages as spam',
    admin: 'paused by the platform',
};

const percent = (part: number, whole: number): string => `${whole === 0 ? 0 : Number(((part / whole) * 100).toFixed(2))} %`;

/** What pauses an Account, as it stands: bounces for a missing address among all that ended, complaints among the delivered. */
export const mailRates = ({ week }: Pick<MailAccount, 'week'>): string =>
    `${week.noAddress} missing addresses (${percent(week.noAddress, week.delivered + week.noAddress + week.bounced)}), ${week.complained} complaints (${percent(week.complained, week.delivered)})`;

/** The limit an admin typed, null for the pool's own; undefined when it is none. */
export const typedLimit = (text: string): number | null | undefined => {
    const typed = text.trim();
    return typed === '' ? null : /^\d{1,8}$/.test(typed) && Number(typed) <= 10_000_000 ? Number(typed) : undefined;
};
