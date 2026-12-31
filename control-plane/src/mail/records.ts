/**
 * The DNS records behind Mail (ARCHITECTURE.md, "Mail"; decisions 241 and
 * 253): what a customer sets for a Mail domain, and what the installation
 * publishes once for all of them. Pure.
 */
import type { MailDomainRecord, MailDomainRecordState } from '@openupstream/sdk';

export const DKIM_SELECTORS = ['oup1', 'oup2'] as const;
export type DkimSelector = (typeof DKIM_SELECTORS)[number];

/** Where a Mail domain's DKIM CNAME points: a name of its own, which the wildcard record answers. */
export const dkimTarget = (mailDomainId: string, selector: DkimSelector, hostDomain: string): string => `${mailDomainId}.${selector}.dkim.${hostDomain}`;

/** The host that takes the bounces, with the MX and SPF records. */
export const bounceHost = (hostDomain: string): string => `bounce.${hostDomain}`;

/** The wildcard TXT record that publishes a selector's key for every Mail domain. */
export const dkimWildcard = (selector: DkimSelector, publicKey: string, hostDomain: string): { readonly name: string; readonly value: string } => ({
    name: `*.${selector}.dkim.${hostDomain}`,
    value: `v=DKIM1; k=rsa; p=${publicKey}`,
});

/** What a check found per record; undefined: not checked yet. */
export interface RecordStates {
    readonly dkim1: MailDomainRecordState;
    readonly dkim2: MailDomainRecordState;
    readonly bounce: MailDomainRecordState;
    readonly dmarc: MailDomainRecordState;
}

/** The records of a Mail domain, the required ones first. */
export const mailDomainRecords = (
    mail: { readonly id: string; readonly domain: string; readonly bounceLabel: string },
    hostDomain: string,
    states: RecordStates,
): MailDomainRecord[] => [
    ...DKIM_SELECTORS.map(
        (selector): MailDomainRecord => ({
            purpose: 'dkim',
            required: true,
            type: 'CNAME',
            name: `${selector}._domainkey.${mail.domain}`,
            value: dkimTarget(mail.id, selector, hostDomain),
            state: selector === 'oup1' ? states.dkim1 : states.dkim2,
        }),
    ),
    { purpose: 'bounce', required: false, type: 'CNAME', name: `${mail.bounceLabel}.${mail.domain}`, value: bounceHost(hostDomain), state: states.bounce },
    { purpose: 'dmarc', required: false, type: 'TXT', name: `_dmarc.${mail.domain}`, value: 'v=DMARC1; p=none', state: states.dmarc },
];

/** At most this many names are looked up for a DMARC policy, however many labels the domain has. */
const DMARC_LOOKUPS = 8;

/**
 * Where a domain's DMARC policy may be: at the domain or at a domain above
 * it, down to two labels. Of a long name the domain itself and the shortest
 * ones above it, as DMARC's tree walk does.
 */
export const dmarcNames = (domain: string): string[] => {
    const labels = domain.split('.');
    const names = labels.slice(0, -1).map((_, index) => `_dmarc.${labels.slice(index).join('.')}`);
    return names.length <= DMARC_LOOKUPS ? names : [...names.slice(0, 1), ...names.slice(1 - DMARC_LOOKUPS)];
};

/** Whether a TXT record is a DMARC policy (RFC 7489: the version tag comes first). */
export const isDmarc = (text: string): boolean => /^v\s*=\s*DMARC1\s*(;|$)/.test(text);
