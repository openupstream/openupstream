/**
 * Custom domains whose hostname lies in a DNS zone of their Project
 * (ARCHITECTURE.md, decision 259; ADR-0026). Such a Domain gets its
 * platform record by itself, or, where other records answer for the name,
 * once the Account points it here. It needs no TXT proof: it is verified
 * when the DNS provider has the record and public DNS delegates the zone's
 * domain to us alone. Not sooner, since its Routes are served from then on,
 * and a certificate asked for before the name leads here fails and is tried
 * again only after an hour.
 */
import type { DomainDns } from '@openupstream/sdk';
import type pg from 'pg';
import { unlessUnique } from '../db/errors.js';
import { inTransaction } from '../db/transaction.js';
import { type Result, err, ok } from '../result.js';
import { type CheckedRecord, certificateBlockers, nameIn, platformRecord, pointingOf } from './records.js';
import { type DnsHosting, delegatedOnlyTo, insertRecords, ownNameservers, pointFreeNames, recordRows } from './store.js';

/** Zones that hold the hostname: verified ones never lie below one another, so there is one at most. */
const HOLDS = (hostname: string, zone: string) => `(${hostname} = ${zone}.domain or right(${hostname}, length(${zone}.domain) + 1) = '.' || ${zone}.domain)`;

interface HoldingZone {
    readonly id: string;
    readonly domain: string;
}

const lockHoldingZone = async (client: pg.PoolClient, projectId: string, hostname: string): Promise<HoldingZone | undefined> =>
    (
        await client.query<HoldingZone>(
            `select id, domain from dns_zones z where z.project_id = $1 and z.verified_at is not null and ${HOLDS('$2::text', 'z')} for update`,
            [projectId, hostname],
        )
    ).rows[0];

type NamedRecord = CheckedRecord & { readonly id: string };

const shown = ({ id, name, type, value }: NamedRecord) => ({ id, name, type, value });

/** What the Project's verified zones say about each of `hostnames`; those in no such zone are left out. */
export async function domainsDns(pool: pg.Pool, hosting: DnsHosting, projectId: string, hostnames: readonly string[]): Promise<ReadonlyMap<string, DomainDns>> {
    if (hostnames.length === 0) {
        return new Map();
    }
    const zones = await pool.query<HoldingZone & { hostname: string; token: string; delegated_to: string[] | null }>(
        `select h.hostname, z.id, z.domain, z.token, z.delegated_to
           from unnest($2::text[]) as h (hostname) join dns_zones z on ${HOLDS('h.hostname', 'z')}
          where z.project_id = $1 and z.verified_at is not null`,
        [projectId, hostnames],
    );
    if (zones.rows.length === 0) {
        return new Map();
    }
    // Only what has a say: the hostnames' own records, NS records, which may hand them away, and CAA records and wildcards, which hold for the names below them.
    const { rows } = await pool.query<NamedRecord & { zone_id: string }>(
        `select r.id, r.zone_id, r.name, r.type, r.ttl, r.value from dns_records r
          where r.zone_id = any($1) and (r.type in ('NS', 'CAA') or left(r.name, 1) = '*' or r.name = any($2)) order by r.name, r.type, r.value collate "C"`,
        [zones.rows.map((zone) => zone.id), zones.rows.map((zone) => nameIn(zone.hostname, zone.domain))],
    );
    return new Map(
        zones.rows.map((zone) => {
            const name = nameIn(zone.hostname, zone.domain);
            const records = rows.filter((record) => record.zone_id === zone.id);
            const { pointsHere, replaced, wildcard, blockedBy } = pointingOf(name, records);
            const certificateBlockedBy = certificateBlockers(name, records).map(shown);
            const delegated = delegatedOnlyTo(zone.delegated_to ?? [], [...hosting.nameservers, ...ownNameservers(zone.token, hosting)]);
            return [zone.hostname, { zoneId: zone.id, zone: zone.domain, delegated, pointsHere, replaced: replaced.map(shown), wildcard: wildcard.map(shown), blockedBy: blockedBy.map(shown), certificateBlockedBy }];
        }),
    );
}

/** For a Domain just made: its platform record, if the Project has a zone for it and the name is free there. */
export async function pointNewDomain(client: pg.PoolClient, hosting: DnsHosting, projectId: string, hostname: string): Promise<void> {
    const zone = await lockHoldingZone(client, projectId, hostname);
    if (zone !== undefined) {
        await pointFreeNames(client, hosting, zone, [hostname]);
    }
}

/** A deleted Domain's platform record goes with it, so that nothing leads here for a name nobody serves; it stays while another Project serves the name. */
export const unpointDomain = (client: pg.PoolClient, projectId: string, hostname: string) =>
    client.query(
        `delete from dns_records r using dns_zones z
          where r.zone_id = z.id and z.project_id = $1 and r.type = 'PLATFORM'
            and $2 = case when r.name = '@' then z.domain else r.name || '.' || z.domain end
            and not exists (select 1 from domains d where d.hostname = $2 and d.verified_at is not null)`,
        [projectId, hostname],
    );

export type PointError =
    | { readonly kind: 'no-zone' }
    | { readonly kind: 'blocked'; readonly records: readonly CheckedRecord[]; readonly zone: string }
    | { readonly kind: 'limit'; readonly limit: number };

/** Puts the platform record in place of the hostname's A, AAAA and CNAME records, at once; other records in the way are never touched. */
export const pointHostname = (pool: pg.Pool, hosting: DnsHosting, projectId: string, hostname: string): Promise<Result<void, PointError>> =>
    inTransaction(
        pool,
        async (client): Promise<Result<void, PointError>> => {
            const zone = await lockHoldingZone(client, projectId, hostname);
            if (zone === undefined) {
                return err({ kind: 'no-zone' });
            }
            const rows = await recordRows(client, zone.id);
            const name = nameIn(hostname, zone.domain);
            const { pointsHere, replaced, blockedBy } = pointingOf(name, rows);
            if (blockedBy.length > 0) {
                return err({ kind: 'blocked', records: blockedBy, zone: zone.domain });
            }
            if (pointsHere) {
                return ok(undefined);
            }
            if (rows.length - replaced.length >= hosting.recordsPerZone) {
                return err({ kind: 'limit', limit: hosting.recordsPerZone });
            }
            await client.query('delete from dns_records where id = any($1)', [replaced.map((record) => record.id)]);
            await insertRecords(client, zone.id, [platformRecord(name, hosting.ingress)]);
            return ok(undefined);
        },
        (result) => result.ok,
    );

/**
 * Verifies every pending Domain whose name leads here now, and answers how
 * many. Run whenever one of its conditions may have come true: a report of
 * the DNS operator, a look at the delegations, a new Domain.
 */
export async function verifyHostedDomains(pool: pg.Pool, hosting: DnsHosting): Promise<number> {
    const verified = await unlessUnique(
        pool.query(
            `update domains d set verified_at = now()
               from dns_zones z join dns_records r on r.zone_id = z.id
              where d.kind = 'custom' and d.verified_at is null
                and z.project_id = d.project_id and z.verified_at is not null
                and r.type = 'PLATFORM' and r.state = 'applied'
                and d.hostname = case when r.name = '@' then z.domain else r.name || '.' || z.domain end
                and cardinality(z.delegated_to) > 0
                and not exists (select 1 from unnest(z.delegated_to) as name
                                 where not exists (select 1 from unnest($1::text[]) as ours where name in (ours, z.token || '.' || ours)))
                and not exists (select 1 from dns_records n where n.zone_id = z.id and n.type = 'NS' and right(r.name, length(n.name) + 1) = '.' || n.name)
                and not exists (select 1 from domains other where other.hostname = d.hostname and other.verified_at is not null)`,
            [hosting.nameservers],
        ),
        // Another Project proved one of them at the same moment: the next run leaves it out.
        undefined,
    );
    return verified.ok ? (verified.value.rowCount ?? 0) : 0;
}
