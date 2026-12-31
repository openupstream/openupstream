/** Switching a zone's DNSSEC on and off (ARCHITECTURE.md, decision 260; ADR-0026). The DNS operator does it at the provider. */
import type { DnsZone } from '@openupstream/sdk';
import type pg from 'pg';
import { type Result, err, ok } from '../result.js';
import type { DsLookup } from './delegation.js';
import { type SignedRow, keyNeeded, recordParentDs } from './dnssec.js';
import { type DnsHosting, getZone } from './store.js';

export type SigningError =
    | { readonly kind: 'not-found' }
    /** Not verified, or not delegated to us alone. */
    | { readonly kind: 'not-in-use' }
    /** The parent has our DS record, or resolvers may have it until then. */
    | { readonly kind: 'ds-in-use'; readonly until: Date | null }
    | { readonly kind: 'unavailable'; readonly reason: string };

const answer = async (pool: pg.Pool, hosting: DnsHosting, projectId: string, id: string): Promise<Result<DnsZone, SigningError>> => {
    const zone = await getZone(pool, hosting, projectId, id);
    return zone === undefined ? err({ kind: 'not-found' }) : ok(zone);
};

/**
 * Has the zone signed. Only one that is in use: before the nameservers
 * change, the DS record it gets would make the domain's present provider's
 * answers invalid.
 */
export async function startSigning(pool: pg.Pool, hosting: DnsHosting, projectId: string, id: string): Promise<Result<DnsZone, SigningError>> {
    const zone = await getZone(pool, hosting, projectId, id);
    if (zone === undefined) {
        return err({ kind: 'not-found' });
    }
    if (zone.delegation?.state !== 'active') {
        return err({ kind: 'not-in-use' });
    }
    // Being switched off, it may have lost its key already: the operator says which it has.
    await pool.query(`update dns_zones set signing = 'on', dnskey = case when signing = 'off' then null else dnskey end,
                parent_ds_ttl = case when signing = 'on' then parent_ds_ttl end
          where id = $1 and verified_at is not null`, [id]);
    return answer(pool, hosting, projectId, id);
}

/** Has signing stopped, once no resolver can expect it any more. Asks the parent now, whatever was known. */
export async function stopSigning(pool: pg.Pool, hosting: DnsHosting, lookup: DsLookup, projectId: string, id: string): Promise<Result<DnsZone, SigningError>> {
    const row = async () =>
        (
            await pool.query<SignedRow & { id: string; signing: 'on' | 'off' | null }>(
                'select id, domain, signing, dnskey, parent_ds, ds_cached_until from dns_zones where id = $1 and project_id = $2',
                [id, projectId],
            )
        ).rows[0];
    const zone = await row();
    if (zone === undefined) {
        return err({ kind: 'not-found' });
    }
    if (zone.signing !== 'on') {
        return answer(pool, hosting, projectId, id);
    }
    const found = await lookup(zone.domain);
    if (!found.ok) {
        return err({ kind: 'unavailable', reason: found.error });
    }
    await recordParentDs(pool, zone, found.value);
    const now = await row();
    if (now === undefined) {
        return err({ kind: 'not-found' });
    }
    const needed = keyNeeded(now, new Date());
    if (needed !== undefined) {
        return err({ kind: 'ds-in-use', until: needed.until });
    }
    // Only as it was judged: a key reported meanwhile may have a DS record.
    await pool.query(`update dns_zones set signing = 'off' where id = $1 and signing = 'on' and dnskey is not distinct from $2`, [id, now.dnskey]);
    return answer(pool, hosting, projectId, id);
}
