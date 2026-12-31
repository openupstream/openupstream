/** The DNS operator's pass, run by runPasses (../databases/loop.ts). */
import type { DnsReports, FetchDnsZones } from '../control-plane.js';
import type { PassLog } from '../databases/loop.js';
import type { DnsProvider } from './provider.js';
import { reconcileDns } from './reconcile.js';

/**
 * The two names of DNS_NAMESERVERS. They decide which zones are the
 * installation's, so nothing but two host names is taken: every name is
 * below an empty one.
 */
export function parseNameservers(value: string): readonly string[] | undefined {
    const names = value.split(',').map((name) => name.trim().toLowerCase());
    return names.length === 2 && names[0] !== names[1] && names.every((name) => /^([a-z0-9-]+\.)+[a-z0-9-]+$/.test(name)) ? names : undefined;
}

/** One pass, reduced to a log entry. Never throws. */
export async function dnsPass(fetchZones: FetchDnsZones, provider: DnsProvider, reports: DnsReports, nameservers: readonly string[]): Promise<PassLog> {
    const rows = await fetchZones();
    if (!rows.ok) {
        // Nothing is changed without a listing.
        return { msg: 'cannot get the DNS zones', error: rows.error };
    }
    const result = await reconcileDns(rows.value, provider, reports, nameservers);
    if (!result.ok) {
        return { msg: 'cannot read the DNS provider', error: result.error.reason };
    }
    return {
        msg: 'dns pass done',
        zones: rows.value.filter((row) => row.kind === 'publish').length,
        ...Object.fromEntries(Object.entries(result.value).filter(([, domains]) => domains.length > 0)),
    };
}
