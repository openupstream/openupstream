/**
 * What a DNS record may be (ARCHITECTURE.md, decisions 246 and 254): each
 * record brought to one written form, so the same record is stored once,
 * and the rules records of one name have for each other. All of it is
 * pure; the store applies it with the zone's row locked.
 */
import { isIPv4, isIPv6 } from 'node:net';
import { DNS_PLATFORM_TTL, DNS_TTL, type DnsRecordInput, type DnsRecordType } from '@openupstream/sdk';
import { type Result, err, ok } from '../result.js';

/** A record in its stored form: the name relative (`@` for the domain), names in the value in full without a trailing dot. */
export interface CheckedRecord {
    readonly name: string;
    readonly type: DnsRecordType;
    readonly ttl: number;
    readonly value: string;
}

/** Long enough for DKIM keys and long SPF records; more does not fit a UDP answer. */
const MAX_TXT_LENGTH = 2048;

/** A label of a record's name: underscores too (`_dmarc`, `_sip._tcp`). */
const LABEL = '[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?';
const NAME = new RegExp(`^(\\*|${LABEL})(\\.${LABEL})*$`);
const HOST = new RegExp(`^${LABEL}(\\.${LABEL})+$`);

/** A record's name relative to `domain`, or why it is none. */
export function relativeName(name: string, domain: string): Result<string, string> {
    const lower = name.trim().toLowerCase();
    if (lower === '@' || lower === `${domain}.`) {
        return ok('@');
    }
    if (lower.endsWith('.') && !lower.endsWith(`.${domain}.`)) {
        return err(`${name} is not in ${domain}`);
    }
    const relative = lower.endsWith('.') ? lower.slice(0, -domain.length - 2) : lower;
    // Almost always a full name without its trailing dot, which would become www.example.com.example.com.
    if (relative === domain || relative.endsWith(`.${domain}`)) {
        return err(`${name} would become ${relative}.${domain}: leave ${domain} out, or end the name with a dot`);
    }
    return NAME.test(relative) && `${relative}.${domain}`.length <= 253
        ? ok(relative)
        : err(`${name} is not a record name: labels of letters, digits, hyphens and underscores, * only as the first`);
}

export const fullName = (name: string, domain: string): string => (name === '@' ? domain : `${name}.${domain}`);

const hostOf = (host: string): Result<string, string> => {
    const lower = host.toLowerCase().replace(/\.$/, '');
    return lower.length <= 253 && HOST.test(lower) && !isIPv4(lower) ? ok(lower) : err(`${host} is not a full hostname such as mail.example.com`);
};

const uint16 = (text: string): number | undefined => (/^\d{1,5}$/.test(text) && Number(text) <= 65_535 ? Number(text) : undefined);

/** `count` numbers from 0 to 65535 and a hostname. */
const numbersAndHost = (value: string, count: number, form: string): Result<string, string> => {
    const parts = value.split(/\s+/);
    const numbers = parts.slice(0, count).map(uint16);
    if (parts.length !== count + 1 || numbers.some((number) => number === undefined)) {
        return err(`expected ${form}`);
    }
    // The root name says that there is none: no mail (RFC 7505, with priority 0), no such service (RFC 2782).
    if (parts[count] === '.' && (count !== 1 || numbers[0] === 0)) {
        return ok([...numbers, '.'].join(' '));
    }
    const host = hostOf(parts[count] ?? '');
    return host.ok ? ok([...numbers, host.value].join(' ')) : host;
};

/** IPv6 in its one short form (RFC 5952), as the URL parser writes it. */
const shortIpv6 = (value: string): string => new URL(`http://[${value}]/`).hostname.slice(1, -1);

function checkedValue(type: Exclude<DnsRecordType, 'PLATFORM'>, raw: string): Result<string, string> {
    const value = type === 'TXT' ? raw : raw.trim();
    switch (type) {
        case 'A':
            return isIPv4(value) ? ok(value) : err(`${value} is not an IPv4 address`);
        case 'AAAA':
            return isIPv6(value) && !value.includes('%') ? ok(shortIpv6(value)) : err(`${value} is not an IPv6 address`);
        case 'CNAME':
        case 'NS':
            return hostOf(value);
        case 'MX':
            return numbersAndHost(value, 1, 'a priority and a mail server, such as 10 mail.example.com');
        case 'SRV':
            return numbersAndHost(value, 3, 'priority, weight, port and target, such as 1 2 5060 sip.example.com');
        case 'CAA': {
            const match = /^(0|128)\s+([a-z0-9]{1,15})\s+(?:"([\x20-\x21\x23-\x7e]{1,255})"|([\x21\x23-\x7e]{1,255}))$/i.exec(value);
            return match === null
                ? err('expected flags (0 or 128), a tag and a value, such as 0 issue "letsencrypt.org"')
                : ok(`${match[1]} ${match[2]?.toLowerCase()} "${match[3] ?? match[4]}"`);
        }
        case 'TXT':
            return value.length >= 1 && value.length <= MAX_TXT_LENGTH && /^[\x20-\x7e]*$/.test(value)
                ? ok(value)
                : err(`a TXT value has 1 to ${MAX_TXT_LENGTH} printable ASCII characters`);
    }
}

/** The record that points `name` at the platform, whose ingress name is `ingress`. */
export const platformRecord = (name: string, ingress: string): CheckedRecord => ({ name, type: 'PLATFORM', ttl: DNS_PLATFORM_TTL, value: ingress });

/**
 * The record in its stored form, or why it is refused. A CNAME to the
 * platform's `ingress` name is what a custom domain has at another DNS
 * provider; here it becomes a platform record, the domain itself included.
 */
export function checkRecord(input: DnsRecordInput, domain: string, ingress: string): Result<CheckedRecord, string> {
    const name = relativeName(input.name, domain);
    if (!name.ok) {
        return name;
    }
    const target = input.value?.trim().toLowerCase().replace(/\.$/, '');
    if (input.type === 'PLATFORM' || (input.type === 'CNAME' && target === ingress)) {
        return target === undefined || target === ingress ? ok(platformRecord(name.value, ingress)) : err('a platform record has no value to choose: leave it out');
    }
    if (input.value === undefined) {
        return err(`a ${input.type} record needs a value`);
    }
    const ttl = input.ttl ?? DNS_TTL.default;
    if (!Number.isInteger(ttl) || ttl < DNS_TTL.min || ttl > DNS_TTL.max) {
        return err(`a TTL is ${DNS_TTL.min} to ${DNS_TTL.max} seconds`);
    }
    if (name.value === '@' && input.type === 'NS') {
        return err(`the NS records of ${domain} itself are the platform's`);
    }
    if (name.value === '@' && input.type === 'CNAME') {
        return err(`${domain} itself cannot be a CNAME; use a PLATFORM record to point it at the platform, A and AAAA records, or a CNAME at www`);
    }
    const value = checkedValue(input.type, input.value);
    return value.ok ? ok({ name: name.value, type: input.type, ttl, value: value.value }) : value;
}

export const sameRecord = (a: CheckedRecord, b: CheckedRecord): boolean => a.name === b.name && a.type === b.type && a.value === b.value;

/** Types that a platform record answers instead of, at any name. */
export const ADDRESS_TYPES: readonly DnsRecordType[] = ['A', 'AAAA', 'CNAME'];

/** Below the domain itself a platform record is a CNAME at the DNS provider (decision 252), and that stands alone. */
const standsAlone = ({ name, type }: CheckedRecord): boolean => type === 'CNAME' || (type === 'PLATFORM' && name !== '@');

/** Whether two different records of one name exclude each other. */
export const excludes = (a: CheckedRecord, b: CheckedRecord): boolean =>
    standsAlone(a) || standsAlone(b) || (a.type === 'PLATFORM' && ADDRESS_TYPES.includes(b.type)) || (b.type === 'PLATFORM' && ADDRESS_TYPES.includes(a.type));

/** Why `record` cannot stand beside `others`: twice the same, or a CNAME or platform record next to what it excludes. */
export function conflictWith(record: CheckedRecord, others: readonly CheckedRecord[]): string | undefined {
    const atName = others.filter((other) => other.name === record.name);
    if (atName.some((other) => sameRecord(other, record))) {
        return `the zone has this ${record.type} record at ${record.name} already`;
    }
    const excluded = atName.filter((other) => excludes(record, other));
    if (excluded.length === 0) {
        return undefined;
    }
    if (excluded.some((other) => other.type === 'PLATFORM')) {
        return `${record.name} points at the platform, and ${record.type} cannot stand beside its platform record`;
    }
    if (excluded.some((other) => other.type === 'CNAME')) {
        return `${record.name} is a CNAME, and nothing can stand beside it`;
    }
    const kind = record.type === 'PLATFORM' ? 'a platform record' : 'a CNAME';
    return `${record.name} has other records (${[...new Set(excluded.map((other) => other.type))].join(', ')}), and ${kind} cannot stand beside them`;
}

/**
 * The records of `domain` once those of the zone `child`, below it, move
 * into it (decision 254). What `domain` had at or below the child's name
 * goes: while the child was a zone of its own those were never answered,
 * and the NS records that delegated it would hide the moved ones.
 */
export function mergedRecords(
    domain: string,
    records: readonly CheckedRecord[],
    child: { readonly domain: string; readonly records: readonly CheckedRecord[] },
): CheckedRecord[] {
    const at = child.domain.slice(0, -domain.length - 1);
    return [
        ...records.filter((record) => record.name !== at && !record.name.endsWith(`.${at}`)),
        ...child.records.map((record) => ({ ...record, name: record.name === '@' ? at : `${record.name}.${at}` })),
    ];
}

/** `hostname` relative to `domain`, which is the hostname or above it. */
export const nameIn = (hostname: string, domain: string): string => (hostname === domain ? '@' : hostname.slice(0, -domain.length - 1));

/** What Let's Encrypt calls itself in CAA records, for its staging environment too. */
const CERTIFICATE_ISSUER = 'letsencrypt.org';
/** CAA tags it knows: any other one stops it when marked critical (flags 128). */
const KNOWN_CAA_TAGS = ['issue', 'issuewild', 'iodef', 'issuemail', 'issuevmc'];

/**
 * Whether an `issue` value lets the platform have a certificate: Let's
 * Encrypt, over HTTP-01 (RFC 8657), and bound to no ACME account, since the
 * platform's is not the customer's.
 */
const allowsPlatform = (value: string): boolean => {
    const [issuer, ...parameters] = value.split(';').map((part) => part.trim());
    const pairs = parameters.filter((part) => part !== '').map((part) => part.split('=').map((side) => side.trim()));
    const methods = pairs.filter(([tag]) => tag === 'validationmethods');
    return (
        issuer === CERTIFICATE_ISSUER &&
        pairs.every(([tag, text]) => text !== undefined && tag !== 'accounturi') &&
        (methods.length === 0 || (methods.length === 1 && (methods[0]?.[1] ?? '').split(',').includes('http-01')))
    );
};

/**
 * The CAA records of a zone that keep Let's Encrypt from issuing a
 * certificate for `name` (RFC 8659): those of the closest name that has
 * any, `name` itself or one above it, decide. Records above the zone are
 * not known here.
 */
export function certificateBlockers<R extends CheckedRecord>(name: string, records: readonly R[]): readonly R[] {
    if (records.some((record) => record.type === 'NS' && record.name !== '@' && (name === record.name || name.endsWith(`.${record.name}`)))) {
        return [];
    }
    const labels = name === '@' ? [] : name.split('.');
    const names = [...labels.map((_, index) => labels.slice(index).join('.')), '@'];
    const deciding = names.map((at) => records.filter((record) => record.type === 'CAA' && record.name === at)).find((set) => set.length > 0) ?? [];
    const parsed = deciding.map((record) => {
        const [, flags = '', tag = '', value = ''] = /^(\d+) (\S+) "(.*)"$/.exec(record.value) ?? [];
        return { record, flags, tag, value };
    });
    const unknown = parsed.filter(({ flags, tag }) => flags === '128' && !KNOWN_CAA_TAGS.includes(tag));
    const issue = parsed.filter(({ tag }) => tag === 'issue');
    return (unknown.length > 0 ? unknown : issue.some(({ value }) => allowsPlatform(value)) ? [] : issue).map(({ record }) => record);
}

export interface Pointing<R> {
    readonly pointsHere: boolean;
    /** What a platform record would take the place of. */
    readonly replaced: readonly R[];
    /** What answers for the name now, without a record of its own, and would not once it had a platform record. */
    readonly wildcard: readonly R[];
    /** What must be gone first. */
    readonly blockedBy: readonly R[];
}

/** Whether `name` points at the platform among the zone's `records`, and what stands in the way of it if not. */
export function pointingOf<R extends CheckedRecord>(name: string, records: readonly R[]): Pointing<R> {
    // NS records above the name hand it to other nameservers: nothing the zone has at it is answered.
    const handedAway = records.filter((record) => record.type === 'NS' && name.endsWith(`.${record.name}`));
    const atName = records.filter((record) => record.name === name);
    if (atName.some((record) => record.type === 'PLATFORM')) {
        return { pointsHere: handedAway.length === 0, replaced: [], wildcard: [], blockedBy: handedAway };
    }
    const wanted = platformRecord(name, '');
    const excluded = atName.filter((record) => excludes(wanted, record));
    // Of the wildcards above the name the closest one, also where a name between the two would keep it from answering: the Account decides then, rather than a site going down.
    const above = name === '@' ? [] : name.split('.').map((_, index, labels) => ['*', ...labels.slice(index + 1)].join('.'));
    const answering = above.map((wildcard) => records.filter((record) => record.name === wildcard && ADDRESS_TYPES.includes(record.type))).find((found) => found.length > 0) ?? [];
    return {
        pointsHere: false,
        replaced: excluded.filter((record) => ADDRESS_TYPES.includes(record.type)),
        wildcard: handedAway.length > 0 || atName.length > 0 ? [] : answering,
        blockedBy: [...handedAway, ...excluded.filter((record) => !ADDRESS_TYPES.includes(record.type))],
    };
}
