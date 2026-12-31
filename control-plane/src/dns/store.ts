/**
 * DNS zones and their records as the Accounts want them (ARCHITECTURE.md,
 * decisions 246 and 254; ADR-0026). A zone is pending until one of two
 * proofs shows that the domain is the Account's: a TXT record at its
 * present DNS provider, or its delegation to nameserver names of the
 * zone's own. Records can be prepared before that.
 *
 * Verified zones never lie below one another, since the DNS provider would
 * answer only from the upper one. When a Project verifies `example.com`
 * and has `app.example.com`, the records of the latter move into it.
 */
import { randomBytes } from 'node:crypto';
import { type DnsDelegation, type DnsPublicationState, type DnsRecord, type DnsRecordInput, type DnsRecordState, type DnsRecordType, type DnsZone, type Dnssec, type DnsZoneImport, type ReleasedDnsZone, type TxtRecord, type VerifiedDnsZone, txtRecordName } from '@openupstream/sdk';
import type pg from 'pg';
import { ACCOUNT_HELD, UNIQUE_VIOLATION, unlessCodes } from '../db/errors.js';
import { inTransaction } from '../db/transaction.js';
import type { TxtLookup } from '../domains/dns.js';
import { type Result, err, ok } from '../result.js';
import type { DelegationLookup, DsLookup } from './delegation.js';
import { dsRecordOf, hasOurDs, keyNeeded, recordParentDs } from './dnssec.js';
import { type CheckedRecord, checkRecord, conflictWith, fullName, mergedRecords, nameIn, platformRecord, pointingOf, sameRecord } from './records.js';
import { type LineProblem, parseZoneFile, writeZoneFile } from './zone-file.js';

/** The installation's DNS hosting (config.ts); an installation without it has no DNS zones. */
export interface DnsHosting {
    /** The nameserver names customers delegate to, ours, at the DNS provider's addresses. */
    readonly nameservers: readonly string[];
    readonly zonesPerAccount: number;
    readonly recordsPerZone: number;
    /** The platform's ingress name, `ingress.<customer domain>`: what platform records point at. */
    readonly ingress: string;
}

export interface DnsProofs {
    readonly lookupTxt: TxtLookup;
    readonly lookupDelegation: DelegationLookup;
    readonly lookupDs: DsLookup;
}

interface ZoneRow {
    id: string;
    project_id: string;
    domain: string;
    token: string;
    verified_at: Date | null;
    verified_by: 'txt' | 'delegation' | null;
    created_at: Date;
    record_count: number;
    state: DnsPublicationState;
    state_reason: string | null;
    delegated_to: string[] | null;
    delegation_checked_at: Date | null;
    delegated_since: Date | null;
    signing: 'on' | 'off' | null;
    dnskey: string | null;
    parent_ds: string[] | null;
    parent_ds_checked_at: Date | null;
    ds_cached_until: Date | null;
}

interface RecordRow {
    id: string;
    name: string;
    type: DnsRecordType;
    ttl: number;
    value: string;
    created_at: Date;
    state: DnsRecordState;
    state_reason: string | null;
}

const ZONE_COLUMNS =
    'z.id, z.project_id, z.domain, z.token, z.verified_at, z.verified_by, z.created_at, z.state, z.state_reason, z.delegated_to, z.delegation_checked_at, z.delegated_since, z.signing, z.dnskey, z.parent_ds, z.parent_ds_checked_at, z.ds_cached_until, (select count(*)::int from dns_records r where r.zone_id = z.id) as record_count';
const RECORD_COLUMNS = 'id, name, type, ttl, value, created_at, state, state_reason';

/** The zone's own nameserver names, which resolve to the same nameservers. */
export const ownNameservers = (token: string, hosting: DnsHosting): string[] => hosting.nameservers.map((name) => `${token}.${name}`);

const delegationOf = (row: ZoneRow, hosting: DnsHosting): DnsDelegation | null => {
    if (row.verified_at === null || row.delegated_to === null || row.delegation_checked_at === null) {
        return null;
    }
    const names = [...hosting.nameservers, ...ownNameservers(row.token, hosting)];
    const ours = row.delegated_to.filter((name) => names.includes(name)).length;
    return {
        state: row.delegated_to.length === 0 ? 'none' : ours === 0 ? 'elsewhere' : ours === row.delegated_to.length ? 'active' : 'partly',
        nameservers: row.delegated_to,
        checkedAt: row.delegation_checked_at.toISOString(),
    };
};

/** Resolvers keep a delegation as long as its TTL says, which is two days at .com and .net and no longer elsewhere. */
const DELEGATION_CACHED_MS = 2 * 86_400_000;

const dnssecOf = (row: ZoneRow): Dnssec | null => {
    if (row.verified_at === null) {
        return null;
    }
    const ds = row.dnskey === null ? undefined : dsRecordOf(row.domain, row.dnskey);
    const enterFrom = row.delegated_since === null ? null : new Date(row.delegated_since.getTime() + DELEGATION_CACHED_MS).toISOString();
    return {
        signing: row.signing === null ? 'off' : row.signing === 'off' ? 'stopping' : row.dnskey === null ? 'starting' : 'on',
        dsRecord: ds === undefined || row.signing !== 'on' ? null : { ...ds, enterFrom },
        parent:
            row.parent_ds === null || row.parent_ds_checked_at === null
                ? null
                : {
                      state: row.parent_ds.length === 0 ? 'none' : hasOurDs(row.domain, row.dnskey, row.parent_ds) ? 'ours' : 'other',
                      records: row.parent_ds,
                      checkedAt: row.parent_ds_checked_at.toISOString(),
                  },
        cachedUntil: keyNeeded(row, new Date())?.until?.toISOString() ?? null,
    };
};

const toZone = (row: ZoneRow, hosting: DnsHosting): DnsZone => {
    const own = ownNameservers(row.token, hosting);
    return {
        id: row.id,
        projectId: row.project_id,
        domain: row.domain,
        verification:
            row.verified_at === null || row.verified_by === null
                ? { state: 'pending', txtRecord: { name: txtRecordName(row.domain), value: row.token }, nameservers: own }
                : { state: 'verified', verifiedAt: row.verified_at.toISOString(), by: row.verified_by },
        nameservers: row.verified_by === 'delegation' ? own : [...hosting.nameservers],
        publication: row.verified_at === null ? null : { state: row.state, reason: row.state_reason },
        delegation: delegationOf(row, hosting),
        dnssec: dnssecOf(row),
        recordCount: row.record_count,
        createdAt: row.created_at.toISOString(),
    };
};

const toRecord = (row: RecordRow): DnsRecord => ({
    id: row.id,
    name: row.name,
    type: row.type,
    ttl: row.ttl,
    value: row.value,
    state: row.state,
    reason: row.state_reason,
    createdAt: row.created_at.toISOString(),
});

const newToken = (): string => randomBytes(16).toString('hex');

export async function listZones(pool: pg.Pool, hosting: DnsHosting, projectId: string): Promise<DnsZone[]> {
    const { rows } = await pool.query<ZoneRow>(`select ${ZONE_COLUMNS} from dns_zones z where z.project_id = $1 order by z.domain`, [projectId]);
    return rows.map((row) => toZone(row, hosting));
}

const zoneRow = async (client: pg.Pool | pg.PoolClient, projectId: string, id: string): Promise<ZoneRow | undefined> =>
    (await client.query<ZoneRow>(`select ${ZONE_COLUMNS} from dns_zones z where z.id = $1 and z.project_id = $2`, [id, projectId])).rows[0];

export async function getZone(pool: pg.Pool, hosting: DnsHosting, projectId: string, id: string): Promise<DnsZone | undefined> {
    const row = await zoneRow(pool, projectId, id);
    return row === undefined ? undefined : toZone(row, hosting);
}

export type CreateZoneError =
    | { readonly kind: 'project-deleted' }
    | { readonly kind: 'held' }
    | { readonly kind: 'exists' }
    /** The Project has a verified zone above it: its records belong there. */
    | { readonly kind: 'covered'; readonly by: string }
    | { readonly kind: 'limit'; readonly limit: number };

/** A pending zone, with a token of its own for its proofs. */
export async function createZone(pool: pg.Pool, hosting: DnsHosting, projectId: string, domain: string): Promise<Result<DnsZone, CreateZoneError>> {
    return inTransaction(
        pool,
        async (client): Promise<Result<DnsZone, CreateZoneError>> => {
            // The Account's row, so that two requests cannot both take its last zone; the Project's, so it is not deleted meanwhile.
            const account = await client.query<{ id: string; dns_zone_limit: number | null }>(
                `select a.id, a.dns_zone_limit from accounts a join projects p on p.account_id = a.id
                 where p.id = $1 and p.deleted_at is null for update of a for share of p`,
                [projectId],
            );
            const found = account.rows[0];
            if (found === undefined) {
                return err({ kind: 'project-deleted' });
            }
            const above = await client.query<{ domain: string }>(
                `select domain from dns_zones where project_id = $1 and verified_at is not null and right($2, length(domain) + 1) = '.' || domain`,
                [projectId, domain],
            );
            if (above.rows[0] !== undefined) {
                return err({ kind: 'covered', by: above.rows[0].domain });
            }
            const limit = found.dns_zone_limit ?? hosting.zonesPerAccount;
            const counted = await client.query<{ zones: number }>(
                'select count(*)::int as zones from dns_zones z join projects p on p.id = z.project_id where p.account_id = $1',
                [found.id],
            );
            if ((counted.rows[0]?.zones ?? 0) >= limit) {
                return err({ kind: 'limit', limit });
            }
            const inserted = await unlessCodes(
                client.query<{ id: string }>('insert into dns_zones (project_id, domain, token) values ($1, $2, $3) returning id', [projectId, domain, newToken()]),
                { [UNIQUE_VIOLATION]: { kind: 'exists' } as const, [ACCOUNT_HELD]: { kind: 'held' } as const },
            );
            if (!inserted.ok) {
                return inserted;
            }
            // Just inserted in this transaction.
            return ok(toZone((await zoneRow(client, projectId, inserted.value.rows[0]?.id ?? '')) as ZoneRow, hosting));
        },
        (result) => result.ok,
    );
}

export type VerifyZoneError =
    | { readonly kind: 'not-found' }
    | { readonly kind: 'not-proven'; readonly txtRecord: TxtRecord; readonly found: readonly string[]; readonly nameservers: readonly string[]; readonly delegatedTo: readonly string[] }
    /** A zone of another Project holds the domain, and the domain is delegated to it. */
    | { readonly kind: 'in-use' }
    /** A verified zone above or below it, of another Project; or above it, of this one. */
    | { readonly kind: 'overlaps'; readonly domain: string; readonly ownProject: boolean }
    | { readonly kind: 'too-many-records'; readonly records: number; readonly limit: number; readonly merged: readonly string[] }
    /** An NS record of the zone hands a name above the subdomain's to other nameservers, which would hide its moved records. */
    | { readonly kind: 'delegated-away'; readonly name: string; readonly child: string }
    /** The subdomain zone has a platform record beside others at its own name, which only a zone's own domain can have. */
    | { readonly kind: 'platform-beside'; readonly child: string; readonly types: readonly DnsRecordType[] }
    /** The subdomain zone is signed and its DS record in use, or in resolvers' caches until then: its records would be taken for forged in a zone with another key. */
    | { readonly kind: 'child-signed'; readonly child: string; readonly until: Date | null }
    | { readonly kind: 'unavailable'; readonly reason: string };

/** Serializes verifications: that no two verified zones overlap is checked, not constrained. */
const VERIFY_LOCK = 'dns-zones-verify';

export const delegatedOnlyTo = (delegation: readonly string[], names: readonly string[]): boolean =>
    delegation.length > 0 && delegation.every((name) => names.includes(name));

/**
 * Looks both proofs up now. The delegation counts first: the registry says
 * whose the domain is, so it takes the domain over from any other zone. A
 * TXT record takes it only from a zone the domain is not delegated to,
 * which goes back to pending with a new token. Verified is for good.
 */
export async function verifyZone(
    pool: pg.Pool,
    hosting: DnsHosting,
    proofs: DnsProofs,
    projectId: string,
    id: string,
): Promise<Result<VerifiedDnsZone, VerifyZoneError>> {
    const zone = await zoneRow(pool, projectId, id);
    if (zone === undefined) {
        return err({ kind: 'not-found' });
    }
    if (zone.verified_at !== null) {
        return ok({ ...toZone(zone, hosting), merged: [] });
    }
    const own = ownNameservers(zone.token, hosting);
    const txtRecord = { name: txtRecordName(zone.domain), value: zone.token };
    const [delegation, txt] = await Promise.all([proofs.lookupDelegation(zone.domain), proofs.lookupTxt(txtRecord.name)]);
    const byDelegation = delegation.ok && delegatedOnlyTo(delegation.value, own);
    if (!byDelegation && !(txt.ok && txt.value.includes(txtRecord.value))) {
        // The TXT lookup of a domain delegated to nameservers that do not answer yet fails, which says nothing about the proof.
        const delegatedTo = delegation.ok ? delegation.value : [];
        return !txt.ok && delegatedTo.length === 0
            ? err({ kind: 'unavailable', reason: [delegation, txt].flatMap((lookup) => (lookup.ok ? [] : [lookup.error])).join('; ') })
            : err({ kind: 'not-proven', txtRecord, found: txt.ok ? txt.value : [], nameservers: own, delegatedTo });
    }
    const by = byDelegation ? 'delegation' : 'txt';
    // Delegated here already, nothing answers for the domain until this zone does: no wait for a subdomain's DS record then.
    const signed = byDelegation
        ? []
        : (
              await pool.query<{ id: string; domain: string; dnskey: string | null; parent_ds: string[] | null }>(
                  `select id, domain, dnskey, parent_ds from dns_zones where project_id = $1 and verified_at is not null and dnskey is not null and right(domain, length($2) + 1) = '.' || $2`,
                  [projectId, zone.domain],
              )
          ).rows;
    for (const child of signed) {
        const found = await proofs.lookupDs(child.domain);
        if (!found.ok) {
            return err({ kind: 'unavailable', reason: found.error });
        }
        await recordParentDs(pool, child, found.value);
    }
    return inTransaction(
        pool,
        async (client): Promise<Result<VerifiedDnsZone, VerifyZoneError>> => {
            await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [VERIFY_LOCK]);
            const related = await client.query<{ id: string; project_id: string; domain: string; token: string; dnskey: string | null; parent_ds: string[] | null; ds_cached_until: Date | null }>(
                `select id, project_id, domain, token, dnskey, parent_ds, ds_cached_until from dns_zones
                 where verified_at is not null and (domain = $1 or right($1, length(domain) + 1) = '.' || domain or right(domain, length($1) + 1) = '.' || $1)
                 order by id for update`,
                [zone.domain],
            );
            // Verified by a concurrent request meanwhile.
            if (related.rows.some((other) => other.id === id)) {
                return ok({ ...toZone((await zoneRow(client, projectId, id)) as ZoneRow, hosting), merged: [] });
            }
            const holder = related.rows.find((other) => other.domain === zone.domain);
            if (holder !== undefined && by === 'txt') {
                if (!delegation.ok) {
                    return err({ kind: 'unavailable', reason: delegation.error });
                }
                // Any one of our names counts here: the zone answers for the domain then.
                const names = [...hosting.nameservers, ...ownNameservers(holder.token, hosting)];
                if (delegation.value.some((name) => names.includes(name))) {
                    return err({ kind: 'in-use' });
                }
            }
            const children = related.rows.filter((other) => other.domain.endsWith(`.${zone.domain}`));
            const blocking = related.rows.find((other) => zone.domain.endsWith(`.${other.domain}`)) ?? children.find((child) => child.project_id !== projectId);
            if (blocking !== undefined) {
                return err({ kind: 'overlaps', domain: blocking.domain, ownProject: blocking.project_id === projectId });
            }
            for (const child of byDelegation ? [] : children) {
                const needed = keyNeeded(child, new Date());
                if (needed !== undefined) {
                    return err({ kind: 'child-signed', child: child.domain, until: needed.until });
                }
            }
            const locked = await client.query('select 1 from dns_zones where id = $1 for update', [id]);
            if (locked.rowCount !== 1) {
                return err({ kind: 'not-found' });
            }
            if (children.length > 0) {
                const { rows } = await client.query<RecordRow & { zone_id: string }>(`select zone_id, ${RECORD_COLUMNS} from dns_records where zone_id = any($1)`, [
                    [id, ...children.map((child) => child.id)],
                ]);
                const recordsOf = (zoneId: string) => rows.filter((row) => row.zone_id === zoneId);
                const away = recordsOf(id).filter((record) => record.type === 'NS');
                for (const child of children) {
                    const hiding = away.find((record) => child.domain.endsWith(`.${fullName(record.name, zone.domain)}`));
                    if (hiding !== undefined) {
                        return err({ kind: 'delegated-away', name: fullName(hiding.name, zone.domain), child: child.domain });
                    }
                }
                // At the child's own name a platform record may have others beside it, below the new domain it may not.
                for (const child of children) {
                    const atTop = recordsOf(child.id).filter((record) => record.name === '@');
                    const beside = atTop.filter((record) => record.type !== 'PLATFORM').map((record) => record.type);
                    if (beside.length > 0 && beside.length < atTop.length) {
                        return err({ kind: 'platform-beside', child: child.domain, types: [...new Set(beside)] });
                    }
                }
                const merged = children.reduce<CheckedRecord[]>(
                    (records, child) => mergedRecords(zone.domain, records, { domain: child.domain, records: recordsOf(child.id) }),
                    recordsOf(id),
                );
                if (merged.length > hosting.recordsPerZone) {
                    return err({ kind: 'too-many-records', records: merged.length, limit: hosting.recordsPerZone, merged: children.map((child) => child.domain) });
                }
                await client.query('delete from dns_records where zone_id = $1', [id]);
                await insertRecords(client, id, merged);
                await client.query('delete from dns_zones where id = any($1)', [children.map((child) => child.id)]);
                await recordRemovals(client, children.map((child) => child.domain));
            }
            if (holder !== undefined) {
                await unverify(client, holder.id);
            }
            await client.query(
                `update dns_zones set verified_at = now(), verified_by = $2, delegated_to = $3, delegation_checked_at = case when $3::text[] is null then null else now() end,
                        delegated_since = case when $4 then now() end where id = $1`,
                [id, by, delegation.ok ? delegation.value : null, delegation.ok && delegatedOnlyTo(delegation.value, [...hosting.nameservers, ...own])],
            );
            await client.query('delete from dns_zone_removals where domain = $1', [zone.domain]);
            // Domains the Project had before the zone: without their records they would be gone once it is delegated.
            const hosted = await client.query<{ hostname: string }>(
                `select hostname from domains where project_id = $1 and kind = 'custom' and (hostname = $2 or right(hostname, length($2) + 1) = '.' || $2) order by created_at, id`,
                [projectId, zone.domain],
            );
            await pointFreeNames(client, hosting, zone, hosted.rows.map((row) => row.hostname));
            return ok({ ...toZone((await zoneRow(client, projectId, id)) as ZoneRow, hosting), merged: children.map((child) => child.domain).sort() });
        },
        (result) => result.ok,
    );
}

/** Has the operator delete the domains' zones at the DNS provider. */
const recordRemovals = (client: pg.PoolClient, domains: readonly string[]) =>
    client.query('insert into dns_zone_removals (domain) select unnest($1::text[]) on conflict do nothing', [domains]);

/** Back to pending, with a new token: the old proofs prove nothing any more. */
async function unverify(client: pg.PoolClient, id: string): Promise<void> {
    await client.query(
        `update dns_zones set verified_at = null, verified_by = null, token = $2, state = 'waiting', state_reason = null, delegated_to = null, delegation_checked_at = null,
                delegated_since = null, signing = null, dnskey = null, parent_ds = null, parent_ds_checked_at = null, parent_ds_ttl = null, ds_cached_until = null
          where id = $1`,
        [id, newToken()],
    );
    await client.query(`update dns_records set state = 'waiting', state_reason = null where zone_id = $1`, [id]);
}

/** Takes the domain's verified zone from its Project, for an admin (ADR-0026): pending again, its records kept, no longer served. */
export const releaseZone = (pool: pg.Pool, domain: string): Promise<ReleasedDnsZone | undefined> =>
    inTransaction(
        pool,
        async (client) => {
            const found = await client.query<{ id: string; project_id: string; account_id: string }>(
                `select z.id, z.project_id, p.account_id from dns_zones z join projects p on p.id = z.project_id
                 where z.domain = $1 and z.verified_at is not null for update of z`,
                [domain],
            );
            const zone = found.rows[0];
            if (zone === undefined) {
                return undefined;
            }
            await unverify(client, zone.id);
            await recordRemovals(client, [domain]);
            return { domain, projectId: zone.project_id, accountId: zone.account_id };
        },
        (released) => released !== undefined,
    );

/** `not-confirmed`: a verified zone, whose domain may stop being answered, needs its domain named. */
export async function deleteZone(pool: pg.Pool, projectId: string, id: string, confirm: string | undefined): Promise<'deleted' | 'not-found' | 'not-confirmed'> {
    const deleted = await pool.query(
        `with deleted as (
             delete from dns_zones where id = $1 and project_id = $2 and (verified_at is null or domain = $3) returning domain, verified_at
         ), removal as (
             insert into dns_zone_removals (domain) select domain from deleted where verified_at is not null on conflict do nothing
         )
         select 1 from deleted`,
        [id, projectId, confirm ?? null],
    );
    return deleted.rowCount === 1 ? 'deleted' : (await zoneRow(pool, projectId, id)) === undefined ? 'not-found' : 'not-confirmed';
}

/** By name, the domain itself first, then type and value: the order a zone file has. */
export const recordRows = async (client: pg.Pool | pg.PoolClient, zoneId: string): Promise<RecordRow[]> =>
    (
        await client.query<RecordRow>(`select ${RECORD_COLUMNS} from dns_records where zone_id = $1 order by name <> '@', name collate "C", type, value collate "C"`, [zoneId])
    ).rows;

export const listRecords = async (pool: pg.Pool, zoneId: string): Promise<DnsRecord[]> => (await recordRows(pool, zoneId)).map(toRecord);

export const exportZone = async (pool: pg.Pool, zone: DnsZone): Promise<string> => writeZoneFile(zone.domain, await recordRows(pool, zone.id));

export const insertRecords = async (client: pg.PoolClient, zoneId: string, records: readonly CheckedRecord[]): Promise<RecordRow[]> =>
    (
        await client.query<RecordRow>(
            `insert into dns_records (zone_id, name, type, ttl, value)
             select $1, * from unnest($2::text[], $3::text[], $4::int[], $5::text[]) returning ${RECORD_COLUMNS}`,
            [zoneId, records.map((record) => record.name), records.map((record) => record.type), records.map((record) => record.ttl), records.map((record) => record.value)],
        )
    ).rows;

/**
 * The types whose records at one name have one TTL: a type's own (RFC 2181),
 * and A with AAAA, which bunny.net keeps on one TTL (ADR-0026, "Checks").
 */
const typesWithOneTtl = (type: DnsRecordType): readonly DnsRecordType[] => (type === 'A' || type === 'AAAA' ? ['A', 'AAAA'] : [type]);

/** Gives the records that share the record's TTL the same. */
const alignTtl = (client: pg.PoolClient, zoneId: string, { name, type, ttl }: CheckedRecord) =>
    client.query(
        `update dns_records set ttl = $4, version = version + 1, state = 'waiting', state_reason = null
          where zone_id = $1 and name = $2 and type = any($3) and ttl <> $4`,
        [zoneId, name, typesWithOneTtl(type), ttl],
    );

/** The TTL that the records which share the record's have already. */
const ttlAmong = (record: CheckedRecord, others: readonly CheckedRecord[]): number | undefined =>
    others.find((other) => other.name === record.name && typesWithOneTtl(record.type).includes(other.type))?.ttl;

/** The TTL asked for; without one, that which the record shares. A platform record's is fixed. */
const ttlFor = (record: CheckedRecord, asked: number | undefined, others: readonly CheckedRecord[]): number =>
    record.type === 'PLATFORM' ? record.ttl : (asked ?? ttlAmong(record, others) ?? record.ttl);

/**
 * Gives the Project's custom domains among `hostnames` their platform
 * records where nothing stands in the way or answers for the name, a
 * wildcard included, and the zone has room; the others
 * keep the records they have (decision 259). Call it with the zone's row
 * locked.
 */
export async function pointFreeNames(client: pg.PoolClient, hosting: DnsHosting, zone: { readonly id: string; readonly domain: string }, hostnames: readonly string[]): Promise<void> {
    const rows = await recordRows(client, zone.id);
    const free = hostnames
        .map((hostname) => nameIn(hostname, zone.domain))
        .filter((name) => {
            const { pointsHere, replaced, wildcard, blockedBy } = pointingOf(name, rows);
            return !pointsHere && [...replaced, ...wildcard, ...blockedBy].length === 0;
        });
    await insertRecords(
        client,
        zone.id,
        free.slice(0, Math.max(0, hosting.recordsPerZone - rows.length)).map((name) => platformRecord(name, hosting.ingress)),
    );
}

export type RecordError =
    | { readonly kind: 'not-found' }
    | { readonly kind: 'invalid'; readonly reason: string }
    | { readonly kind: 'conflict'; readonly reason: string }
    | { readonly kind: 'limit'; readonly limit: number };

/** Runs `work` with the zone's row locked, so its records are checked against each other one change at a time. */
export const withZone = <T, E extends { readonly kind: string }>(
    pool: pg.Pool,
    zoneId: string,
    work: (client: pg.PoolClient, domain: string, rows: readonly RecordRow[]) => Promise<Result<T, E>>,
): Promise<Result<T, E | { readonly kind: 'not-found' }>> =>
    inTransaction(
        pool,
        async (client): Promise<Result<T, E | { readonly kind: 'not-found' }>> => {
            const zone = await client.query<{ domain: string }>('select domain from dns_zones where id = $1 for update', [zoneId]);
            return zone.rows[0] === undefined ? err({ kind: 'not-found' }) : work(client, zone.rows[0].domain, await recordRows(client, zoneId));
        },
        (result) => result.ok,
    );

export const createRecord = (pool: pg.Pool, hosting: DnsHosting, zoneId: string, input: DnsRecordInput): Promise<Result<DnsRecord, RecordError>> =>
    withZone<DnsRecord, RecordError>(pool, zoneId, async (client, domain, rows) => {
        const record = checkRecord(input, domain, hosting.ingress);
        if (!record.ok) {
            return err({ kind: 'invalid', reason: record.error });
        }
        const conflict = conflictWith(record.value, rows);
        if (conflict !== undefined) {
            return err({ kind: 'conflict', reason: conflict });
        }
        if (rows.length >= hosting.recordsPerZone) {
            return err({ kind: 'limit', limit: hosting.recordsPerZone });
        }
        const wanted = { ...record.value, ttl: ttlFor(record.value, input.ttl, rows) };
        const [created] = await insertRecords(client, zoneId, [wanted]);
        await alignTtl(client, zoneId, wanted);
        return ok(toRecord(created as RecordRow));
    });

export const updateRecord = (pool: pg.Pool, hosting: DnsHosting, zoneId: string, id: string, input: DnsRecordInput): Promise<Result<DnsRecord, RecordError>> =>
    withZone<DnsRecord, RecordError>(pool, zoneId, async (client, domain, rows) => {
        if (!rows.some((row) => row.id === id)) {
            return err({ kind: 'not-found' });
        }
        const record = checkRecord(input, domain, hosting.ingress);
        if (!record.ok) {
            return err({ kind: 'invalid', reason: record.error });
        }
        const others = rows.filter((row) => row.id !== id);
        const conflict = conflictWith(record.value, others);
        if (conflict !== undefined) {
            return err({ kind: 'conflict', reason: conflict });
        }
        const { name, type, value } = record.value;
        const ttl = ttlFor(record.value, input.ttl, others);
        const updated = await client.query<RecordRow>(
            `update dns_records set name = $2, type = $3, ttl = $4, value = $5, version = version + 1, state = 'waiting', state_reason = null
             where id = $1 returning ${RECORD_COLUMNS}`,
            [id, name, type, ttl, value],
        );
        await alignTtl(client, zoneId, { ...record.value, ttl });
        return ok(toRecord(updated.rows[0] as RecordRow));
    });

export async function deleteRecord(pool: pg.Pool, zoneId: string, id: string): Promise<boolean> {
    return (await pool.query('delete from dns_records where id = $1 and zone_id = $2', [id, zoneId])).rowCount === 1;
}

export type ImportError = { readonly kind: 'not-found' } | { readonly kind: 'refused'; readonly problems: readonly LineProblem[] } | { readonly kind: 'limit'; readonly limit: number };

/** Adds a zone file's records, all or none; those the zone has already stay as they are. */
export const importZone = (pool: pg.Pool, hosting: DnsHosting, zoneId: string, text: string): Promise<Result<DnsZoneImport, ImportError>> =>
    withZone<DnsZoneImport, ImportError>(pool, zoneId, async (client, domain, rows) => {
        const parsed = parseZoneFile(text, domain, hosting.ingress);
        if (!parsed.ok) {
            return err({ kind: 'refused', problems: parsed.error });
        }
        const { records, skipped } = parsed.value;
        // Before they are compared with each other, which takes the square of their number.
        if (records.length > 2 * hosting.recordsPerZone) {
            return err({ kind: 'limit', limit: hosting.recordsPerZone });
        }
        const added: CheckedRecord[] = [];
        const problems: LineProblem[] = [];
        for (const record of records) {
            const present = [...rows, ...added];
            if (present.some((other) => sameRecord(other, record))) {
                continue;
            }
            const conflict = conflictWith(record, present);
            if (conflict === undefined) {
                added.push({ ...record, ttl: ttlAmong(record, present) ?? record.ttl });
            } else {
                problems.push({ line: record.line, reason: conflict });
            }
        }
        if (problems.length > 0) {
            return err({ kind: 'refused', problems });
        }
        if (rows.length + added.length > hosting.recordsPerZone) {
            return err({ kind: 'limit', limit: hosting.recordsPerZone });
        }
        await insertRecords(client, zoneId, added);
        return ok({ added: added.length, unchanged: records.length - added.length, skipped: [...skipped] });
    });

/** How many DNS zones the Account may have; null: as many as the installation allows. False for an unknown Account. */
export async function setZoneLimit(pool: pg.Pool, accountId: string, limit: number | null): Promise<boolean> {
    return (await pool.query('update accounts set dns_zone_limit = $2 where id = $1', [accountId, limit])).rowCount === 1;
}
