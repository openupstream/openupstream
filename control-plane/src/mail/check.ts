/**
 * Looking up a Mail domain's DNS records (ARCHITECTURE.md, "Mail"), for the
 * verify request and for the pass that checks every Mail domain again and
 * again (decision 255), through the cluster's resolver.
 */
import { Resolver } from 'node:dns/promises';
import type { MailHostReport } from '@openupstream/sdk';
import type pg from 'pg';
import { type TxtLookup, txtLookup } from '../domains/dns.js';
import { type Result, err, ok } from '../result.js';
import type { DkimPublicKey } from './keys.js';
import { bounceHost, dkimTarget, dkimWildcard, dmarcNames, isDmarc } from './records.js';
import { type CheckedMailDomain, type FoundStates, type RecordFinding, dueMailDomains, postponeCheck, recordCheck } from './store.js';

export interface MailDns {
    /** The CNAMEs at a name, lowercase and without a final dot; none when it has none or does not exist. */
    readonly cname: (name: string) => Promise<Result<string[], string>>;
    readonly txt: TxtLookup;
}

/** What the resolver answers for a name without such a record; anything else is an outage. */
const NO_RECORDS = new Set(['ENOTFOUND', 'ENODATA']);

const normalized = (name: string): string => name.toLowerCase().replace(/\.$/, '');

/** Short, as for a custom domain's proof: a request waits for it. */
export const mailDns = (resolver: Resolver = new Resolver({ timeout: 2000, tries: 2 })): MailDns => ({
    cname: (name) =>
        resolver.resolveCname(name).then(
            (names) => ok(names.map(normalized)),
            (error: NodeJS.ErrnoException) => (NO_RECORDS.has(error.code ?? '') ? ok([]) : err(error.code ?? String(error))),
        ),
    txt: txtLookup(resolver),
});

const compared = (found: readonly string[], wanted: string): RecordFinding => (found.includes(wanted) ? 'found' : found.length === 0 ? 'missing' : 'different');

/** The DMARC policy nearest to the domain, if any; an outage at one name leaves the question open. */
async function dmarcState(dns: MailDns, domain: string): Promise<'found' | 'missing' | undefined> {
    const answers = await Promise.all(dmarcNames(domain).map((name) => dns.txt(name)));
    return answers.some((answer) => answer.ok && answer.value.some(isDmarc)) ? 'found' : answers.every((answer) => answer.ok) ? 'missing' : undefined;
}

/**
 * What DNS says now. An error when a DKIM record cannot be looked up, which
 * says nothing about the domain; an optional record that cannot be keeps
 * the state it had (undefined).
 */
export async function lookUpRecords(
    dns: MailDns,
    hostDomain: string,
    mail: { readonly id: string; readonly domain: string; readonly bounceLabel: string },
): Promise<Result<FoundStates, string>> {
    const [dkim1, dkim2, bounce, dmarc] = await Promise.all([
        dns.cname(`oup1._domainkey.${mail.domain}`),
        dns.cname(`oup2._domainkey.${mail.domain}`),
        dns.cname(`${mail.bounceLabel}.${mail.domain}`),
        dmarcState(dns, mail.domain),
    ]);
    if (!dkim1.ok) {
        return dkim1;
    }
    if (!dkim2.ok) {
        return dkim2;
    }
    return ok({
        dkim1: compared(dkim1.value, dkimTarget(mail.id, 'oup1', hostDomain)),
        dkim2: compared(dkim2.value, dkimTarget(mail.id, 'oup2', hostDomain)),
        bounce: bounce.ok ? compared(bounce.value, bounceHost(hostDomain)) : undefined,
        dmarc,
    });
}

export interface MailDomainsPassDeps {
    readonly pool: pg.Pool;
    readonly dns: MailDns;
    readonly hostDomain: string;
    readonly log: (entry: Record<string, unknown>) => void;
}

/** How many Mail domains one pass looks up, and how many of them at once. */
const PASS_SIZE = 200;
const AT_ONCE = 10;

/** Looks up the Mail domains whose check is due, a few at once. */
export async function mailDomainsPass({ pool, dns, hostDomain, log }: MailDomainsPassDeps): Promise<void> {
    const due = await dueMailDomains(pool, PASS_SIZE);
    const check = async (mail: CheckedMailDomain): Promise<void> => {
        const found = await lookUpRecords(dns, hostDomain, mail);
        if (!found.ok) {
            log({ msg: 'cannot look up a Mail domain\'s records', mailDomain: mail.id, error: found.error });
            return postponeCheck(pool, mail.id);
        }
        const change = await recordCheck(pool, mail.id, found.value);
        if (change === 'verified' || change === 'lost') {
            log({ msg: change === 'verified' ? 'Mail domain verified' : 'Mail domain no longer verified: its DKIM records are gone', mailDomain: mail.id });
        }
    };
    for (let start = 0; start < due.length; start += AT_ONCE) {
        await Promise.all(due.slice(start, start + AT_ONCE).map(check));
    }
}

/** The wildcard records as the admins see them, each looked up at a name only the wildcard can answer. */
export async function mailHostReport(dns: MailDns, hostDomain: string, keys: readonly DkimPublicKey[]): Promise<MailHostReport> {
    return {
        hostDomain,
        records: await Promise.all(
            keys.map(async ({ selector, publicKey }) => {
                const record = dkimWildcard(selector, publicKey, hostDomain);
                const found = await dns.txt(record.name.replace('*', 'check'));
                return { type: 'TXT' as const, ...record, state: found.ok ? compared(found.value, record.value) : ('unknown' as const) };
            }),
        ),
    };
}
