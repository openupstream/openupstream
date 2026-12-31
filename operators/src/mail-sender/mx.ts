/**
 * Which servers take a domain's mail (ARCHITECTURE.md, "Mail"; decision
 * 249), and which destination they belong to.
 */
import type { MxRecord } from 'node:dns';
import { BlockList, isIPv4 } from 'node:net';
import { getDomain } from 'tldts';
import { EGRESS_EXCEPT_V4 } from '../kubernetes.js';
import { type Result, err, ok } from '../result.js';

export interface MailHost {
    readonly name: string;
    readonly address: string;
}

export interface MailRoute {
    /** Who runs the servers: the registrable domain of the name of the first one with an address. */
    readonly destination: string;
    /** In the order to try them. */
    readonly hosts: readonly MailHost[];
}

export interface NoRoute {
    /** Whether another try can change it. */
    readonly permanent: boolean;
    readonly reason: string;
    /** The enhanced status code (RFC 3463) a server would have given, for what is permanent. */
    readonly status?: string;
}

/** The two lookups, as node:dns's Resolver has them. */
export interface MailLookups {
    readonly resolveMx: (domain: string) => Promise<MxRecord[]>;
    readonly resolve4: (host: string) => Promise<string[]>;
}

/** The servers tried for one delivery at most; big domains list more names for the same. */
const MAX_HOSTS = 5;

const privateRanges = (() => {
    const list = new BlockList();
    for (const range of EGRESS_EXCEPT_V4) {
        const [network = '', prefix = ''] = range.split('/');
        list.addSubnet(network, Number(prefix), 'ipv4');
    }
    return list;
})();

export const isPublicAddress = (address: string): boolean => isIPv4(address) && !privateRanges.check(address, 'ipv4');

type Answer<T> = Result<readonly T[], 'no-name' | 'outage'>;

/** No record of the type is an empty answer. */
const asked = <T>(lookup: Promise<readonly T[]>): Promise<Answer<T>> =>
    lookup.then(
        (records): Answer<T> => ok(records),
        (error: NodeJS.ErrnoException): Answer<T> => (error.code === 'ENODATA' ? ok([]) : err(error.code === 'ENOTFOUND' || error.code === 'EBADNAME' ? 'no-name' : 'outage')),
    );

const permanent = (reason: string, status: string): Result<never, NoRoute> => err({ permanent: true, reason, status });
const temporary = (reason: string): Result<never, NoRoute> => err({ permanent: false, reason });

/** `accepts`: which addresses may be connected to; tests let loopback in. */
export async function mailRoute(dns: MailLookups, domain: string, accepts: (address: string) => boolean = isPublicAddress): Promise<Result<MailRoute, NoRoute>> {
    const mx = await asked(dns.resolveMx(domain));
    if (!mx.ok) {
        return mx.error === 'no-name' ? permanent(`the domain ${domain} does not exist`, '5.1.2') : temporary(`cannot look up the mail servers of ${domain}`);
    }
    // RFC 7505: a single record that names no host.
    if (mx.value.length > 0 && mx.value.every((record) => record.exchange === '' || record.exchange === '.')) {
        return permanent(`${domain} accepts no mail`, '5.1.10');
    }
    const names =
        mx.value.length === 0
            ? [domain]
            : [...mx.value]
                  .filter((record) => record.exchange !== '')
                  .sort((a, b) => a.priority - b.priority || a.exchange.localeCompare(b.exchange))
                  .slice(0, MAX_HOSTS)
                  .map((record) => record.exchange.toLowerCase().replace(/\.$/, ''));
    const answers = await Promise.all(names.map(async (name) => ({ name, found: await asked(dns.resolve4(name)) })));
    const all = answers.flatMap(({ name, found }) => (found.ok ? found.value.map((address) => ({ name, address })) : []));
    const hosts = all.filter((host) => accepts(host.address));
    const [first] = hosts;
    if (first !== undefined) {
        // By a server that is there: a name without an address could be anyone's, and its owner would bear this domain's failures.
        // The private suffixes too: two customers of one cloud's host names are two destinations.
        return ok({ destination: getDomain(first.name, { allowPrivateDomains: true }) ?? first.name, hosts });
    }
    if (answers.some(({ found }) => !found.ok && found.error === 'outage')) {
        return temporary(`cannot look up the addresses of the mail servers of ${domain}`);
    }
    if (all.length > 0) {
        return permanent(`the mail servers of ${domain} are at private addresses`, '5.4.4');
    }
    return mx.value.length === 0 ? permanent(`${domain} has no mail server`, '5.4.4') : temporary(`the mail servers of ${domain} have no IPv4 address`);
}
