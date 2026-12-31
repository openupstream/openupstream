/**
 * DNSSEC of the hosted zones (ARCHITECTURE.md, decision 260; ADR-0026): the
 * DS record that belongs to a zone's key, and what the parent zone has.
 *
 * The parent's DS record makes resolvers insist on signatures by that key.
 * It must not be there before we sign, and signing must not stop until it
 * has gone from the parent and from the resolvers' caches.
 */
import { createHash } from 'node:crypto';
import type { DnssecDsRecord } from '@openupstream/sdk';
import type pg from 'pg';
import type { DsRecords } from './delegation.js';

interface Key {
    readonly flags: number;
    readonly algorithm: number;
    readonly publicKey: string;
    readonly rdata: Buffer;
}

/** A DNSKEY record's value: flags, protocol, algorithm and the key in base64. */
export const DNSKEY = /^(\d{1,5}) 3 (\d{1,3}) ([A-Za-z0-9+/]+={0,2})$/;

const keyOf = (dnskey: string): Key | undefined => {
    const match = DNSKEY.exec(dnskey);
    if (match === null) {
        return undefined;
    }
    const [flags, algorithm, publicKey] = [Number(match[1]), Number(match[2]), match[3] ?? ''];
    return { flags, algorithm, publicKey, rdata: Buffer.concat([Buffer.from([flags >> 8, flags & 0xff, 3, algorithm]), Buffer.from(publicKey, 'base64')]) };
};

/** RFC 4034, appendix B. */
const keyTagOf = (rdata: Buffer): number => {
    const sum = rdata.reduce((total, byte, index) => total + (index % 2 === 0 ? byte << 8 : byte), 0);
    return (sum + ((sum >> 16) & 0xffff)) & 0xffff;
};

const wireName = (domain: string): Buffer => Buffer.concat([...domain.split('.').flatMap((label) => [Buffer.from([label.length]), Buffer.from(label, 'ascii')]), Buffer.from([0])]);

/** The digest types a registry may make a DS record with from the key. */
const DIGESTS: Readonly<Record<number, string>> = { 1: 'sha1', 2: 'sha256', 4: 'sha384' };
const SHA256 = 2;

const digestOf = (domain: string, key: Key, hash: string): string => createHash(hash).update(wireName(domain)).update(key.rdata).digest('hex').toUpperCase();

/** What to enter at the registrar for a zone that is signed with `dnskey`. */
export function dsRecordOf(domain: string, dnskey: string): Omit<DnssecDsRecord, 'enterFrom'> | undefined {
    const key = keyOf(dnskey);
    return key === undefined
        ? undefined
        : { keyTag: keyTagOf(key.rdata), algorithm: key.algorithm, digestType: SHA256, digest: digestOf(domain, key, 'sha256'), flags: key.flags, publicKey: key.publicKey };
}

/** Whether one of the parent's DS records, `key tag, algorithm, digest type, digest`, is for the zone's key. */
export function hasOurDs(domain: string, dnskey: string | null, records: readonly string[] | null): boolean {
    const key = dnskey === null ? undefined : keyOf(dnskey);
    return (
        key !== undefined &&
        (records ?? []).some((record) => {
            const [keyTag, algorithm, digestType, digest] = record.split(' ');
            const hash = DIGESTS[Number(digestType)];
            return Number(keyTag) === keyTagOf(key.rdata) && Number(algorithm) === key.algorithm && hash !== undefined && digest === digestOf(domain, key, hash);
        })
    );
}

/** What of a zone's row says whether its key is still needed. */
export interface SignedRow {
    readonly domain: string;
    readonly dnskey: string | null;
    readonly parent_ds: string[] | null;
    readonly ds_cached_until: Date | null;
}

/**
 * Why the zone's key must stay: the parent has its DS record, or had it so
 * short a time ago that resolvers may. While the zone's key is not known
 * here, any DS record may be its. Undefined when signing may stop.
 */
export const keyNeeded = (zone: SignedRow, now: Date): { readonly until: Date | null } | undefined =>
    (zone.dnskey === null ? (zone.parent_ds ?? []).length > 0 : hasOurDs(zone.domain, zone.dnskey, zone.parent_ds))
        ? { until: null }
        : zone.ds_cached_until !== null && zone.ds_cached_until > now
          ? { until: zone.ds_cached_until }
          : undefined;

/** Resolvers keep nothing longer (RFC 8767 recommends a cap of days); the TTL is the parent's to choose. */
const MAX_DS_TTL = 7 * 86_400;

/** Stores what the parent has now. The time that resolvers may keep our DS record runs from the first look that finds it gone. */
export async function recordParentDs(pool: pg.Pool, zone: { readonly id: string; readonly domain: string; readonly dnskey: string | null; readonly parent_ds: string[] | null }, found: DsRecords): Promise<void> {
    const ours = hasOurDs(zone.domain, zone.dnskey, found.records);
    const had = hasOurDs(zone.domain, zone.dnskey, zone.parent_ds);
    await pool.query(
        `update dns_zones
            set parent_ds = $2, parent_ds_checked_at = now(),
                parent_ds_ttl = case when $3 then $4 else parent_ds_ttl end,
                ds_cached_until = case when $3 then null when $5 then now() + make_interval(secs => coalesce(parent_ds_ttl, 86400)) else ds_cached_until end
          where id = $1 and verified_at is not null`,
        [zone.id, found.records, ours, Math.min(found.ttl, MAX_DS_TTL), had],
    );
}
