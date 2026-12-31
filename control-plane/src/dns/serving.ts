/**
 * The verified DNS zones as the DNS operator has the provider serve them,
 * what it reports back, and whether each domain is delegated to us
 * (ARCHITECTURE.md, decisions 246 and 256; ADR-0026).
 */
import type { DnsPublicationState, DnsRecordRow, DnsZoneReport, DnsZoneRow } from '@openupstream/sdk';
import type pg from 'pg';
import { inTransaction } from '../db/transaction.js';
import type { DelegationLookup, DsLookup } from './delegation.js';
import { recordParentDs } from './dnssec.js';
import { verifyHostedDomains } from './domains.js';
import { type DnsHosting, delegatedOnlyTo, ownNameservers } from './store.js';

/** Every verified zone with its records, and the domains whose zone is to go. Sorted, so the same rows have the same tag. */
export async function listDnsZoneRows(pool: pg.Pool, hosting: DnsHosting): Promise<DnsZoneRow[]> {
    const zones = await pool.query<{
        id: string;
        domain: string;
        token: string;
        verified_by: 'txt' | 'delegation';
        state: DnsPublicationState;
        state_reason: string | null;
        signing: 'on' | 'off' | null;
        dnskey: string | null;
        records: DnsRecordRow[];
    }>(
        // One statement, so a zone is never seen with another moment's records: a merge moves them.
        `select z.id, z.domain, z.token, z.verified_by, z.state, z.state_reason, z.signing, z.dnskey,
                coalesce((select json_agg(json_build_object('id', r.id, 'name', r.name, 'type', r.type, 'ttl', r.ttl, 'value', r.value,
                                                            'version', r.version, 'state', r.state, 'reason', r.state_reason) order by r.id)
                            from dns_records r where r.zone_id = z.id), '[]') as records
           from dns_zones z where z.verified_at is not null order by z.domain`,
    );
    const removals = await pool.query<{ id: string; domain: string }>(
        `select id, domain from dns_zone_removals d
          where not exists (select 1 from dns_zones z where z.domain = d.domain and z.verified_at is not null) order by domain`,
    );
    return [
        ...zones.rows.map((row) => ({
            kind: 'publish' as const,
            id: row.id,
            domain: row.domain,
            nameservers: row.verified_by === 'delegation' ? ownNameservers(row.token, hosting) : hosting.nameservers,
            state: row.state,
            reason: row.state_reason,
            signing: row.signing,
            dnskey: row.dnskey,
            records: row.records,
        })),
        ...removals.rows
            // Verified between the two statements.
            .filter(({ domain }) => !zones.rows.some((zone) => zone.domain === domain))
            .map(({ id, domain }) => ({ kind: 'remove' as const, id, domain })),
    ];
}

/** Stores a report; one about a zone or a record's version that is gone changes nothing. Domains whose platform record is served now are verified. */
export async function reportDnsZone(pool: pg.Pool, hosting: DnsHosting, zoneId: string, report: DnsZoneReport): Promise<void> {
    await inTransaction(
        pool,
        async (client) => {
            // Off is done once there is no key; a key that nobody asked for here, as after a takeover or a restored database, is kept.
            const zone = await client.query(
                `update dns_zones
                    set state = $2, state_reason = $3,
                        dnskey = case when $4 then $5 else dnskey end,
                        signing = case when not $4 then signing
                                       when $5::text is null then nullif(signing, 'off')
                                       else coalesce(signing, 'on') end
                  where id = $1 and verified_at is not null`,
                [zoneId, report.state, report.reason, report.dnskey !== undefined, report.dnskey ?? null],
            );
            if (zone.rowCount !== 1 || report.records.length === 0) {
                return;
            }
            await client.query(
                `update dns_records r set state = reported.state, state_reason = reported.reason
                   from unnest($2::uuid[], $3::int[], $4::text[], $5::text[]) as reported (id, version, state, reason)
                  where r.zone_id = $1 and r.id = reported.id and r.version = reported.version`,
                [
                    zoneId,
                    report.records.map((record) => record.id),
                    report.records.map((record) => record.version),
                    report.records.map((record) => record.state),
                    report.records.map((record) => record.reason),
                ],
            );
        },
        () => true,
    );
    await verifyHostedDomains(pool, hosting);
}

export async function dnsZoneRemoved(pool: pg.Pool, removalId: string): Promise<void> {
    await pool.query('delete from dns_zone_removals where id = $1', [removalId]);
}

/** Lookups at a time: each may wait for nameservers that do not answer. */
const CONCURRENT_LOOKUPS = 10;

/**
 * Asks public DNS where the verified domains are delegated to, and which
 * DS records the zone above has for them: every
 * minute for one that is not delegated to us, or is signed and never had
 * its DS record there, every ten for the others: a DS record that no look
 * has seen would not be waited for when signing stops.
 * A failed lookup leaves what was known and is tried again next time.
 * Domains whose zone is in use now are verified.
 */
export async function delegationsPass(deps: { readonly pool: pg.Pool; readonly hosting: DnsHosting; readonly lookupDelegation: DelegationLookup; readonly lookupDs: DsLookup; readonly log: (entry: Record<string, unknown>) => void }): Promise<void> {
    const { rows } = await deps.pool.query<{ id: string; domain: string; token: string; dnskey: string | null; parent_ds: string[] | null }>(
        `select z.id, z.domain, z.token, z.dnskey, z.parent_ds from dns_zones z
          where z.verified_at is not null
            and (z.delegation_checked_at is null or z.delegation_checked_at < now() - interval '10 minutes'
                 or cardinality(z.delegated_to) = 0
                 or (z.signing = 'on' and z.parent_ds_ttl is null)
                 or exists (select 1 from unnest(z.delegated_to) as name
                             where not exists (select 1 from unnest($1::text[]) as ours where name in (ours, z.token || '.' || ours))))
          order by z.delegation_checked_at nulls first`,
        [deps.hosting.nameservers],
    );
    const queue = [...rows];
    const failed: string[] = [];
    const worker = async (): Promise<void> => {
        for (let zone = queue.shift(); zone !== undefined; zone = queue.shift()) {
            const [found, ds] = await Promise.all([deps.lookupDelegation(zone.domain), deps.lookupDs(zone.domain)]);
            if (found.ok) {
                await deps.pool.query(
                    `update dns_zones set delegated_to = $2, delegation_checked_at = now(), delegated_since = case when $3 then coalesce(delegated_since, now()) end
                      where id = $1 and verified_at is not null`,
                    [zone.id, found.value, delegatedOnlyTo(found.value, [...deps.hosting.nameservers, ...ownNameservers(zone.token, deps.hosting)])],
                );
            } else {
                failed.push(`${zone.domain}: ${found.error}`);
            }
            if (ds.ok) {
                await recordParentDs(deps.pool, zone, ds.value);
            } else {
                failed.push(`${zone.domain}: DS: ${ds.error}`);
            }
        }
    };
    await Promise.all(Array.from({ length: CONCURRENT_LOOKUPS }, worker));
    await verifyHostedDomains(deps.pool, deps.hosting);
    if (failed.length > 0) {
        deps.log({ msg: 'DNS delegations not looked up', failed });
    }
}
