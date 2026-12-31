/**
 * bunny.net as the DNS provider (ADR-0026, "Checks"). Its API is documented
 * at https://bunny.net/docs/api-reference/core/dns-zone; what that leaves
 * out, how a record's parts map to its fields, was read from its answers.
 */
import { type Result, err, ok } from '../result.js';
import type { DnsProvider, DnsRecordContent, ProviderError, ProviderRecord, ProviderRecordType, ProviderZone } from './provider.js';

const TYPE_NUMBERS: Readonly<Record<ProviderRecordType, number>> = { A: 0, AAAA: 1, CNAME: 2, TXT: 3, MX: 4, SRV: 8, CAA: 9, NS: 12 };
const TYPES = new Map(Object.entries(TYPE_NUMBERS).map(([type, number]) => [number, type as ProviderRecordType]));

/** The fields of bunny.net's record that ours need, and those that would make one answer otherwise. */
export interface BunnyRecord {
    readonly Id: number;
    readonly Type: number;
    readonly Ttl: number;
    readonly Name: string | null;
    readonly Value: string | null;
    readonly Priority?: number;
    readonly Weight?: number;
    readonly Port?: number;
    readonly Flags?: number;
    readonly Tag?: string | null;
    readonly Disabled?: boolean;
    readonly Accelerated?: boolean;
    readonly MonitorType?: number;
    readonly SmartRoutingType?: number;
}

interface BunnyZone {
    readonly Id: number;
    readonly Domain: string;
    readonly CustomNameserversEnabled: boolean;
    readonly Nameserver1: string | null;
    readonly Nameserver2: string | null;
    readonly Records: readonly BunnyRecord[] | null;
    readonly DnsSecEnabled?: boolean;
}

/** A record as bunny.net takes it. Every field that has a say in the answer is set, so an update leaves none as it was. */
export function toBunny({ name, type, ttl, value }: DnsRecordContent): Record<string, unknown> {
    const plain = {
        Type: TYPE_NUMBERS[type],
        Ttl: ttl,
        Name: name === '@' ? '' : name,
        Value: value,
        Priority: 0,
        Weight: 0,
        Port: 0,
        Flags: 0,
        Tag: '',
        Disabled: false,
        Accelerated: false,
        MonitorType: 0,
        SmartRoutingType: 0,
    };
    const parts = value.split(' ');
    switch (type) {
        case 'MX':
            return { ...plain, Priority: Number(parts[0]), Value: parts[1] };
        case 'SRV':
            return { ...plain, Priority: Number(parts[0]), Weight: Number(parts[1]), Port: Number(parts[2]), Value: parts[3] };
        case 'CAA':
            // `0 issue "letsencrypt.org"`: the value may have spaces.
            return { ...plain, Flags: Number(parts[0]), Tag: parts[1], Value: parts.slice(2).join(' ').slice(1, -1) };
        default:
            return plain;
    }
}

const host = (name: string): string => (name === '.' ? name : name.toLowerCase().replace(/\.$/, ''));

export function fromBunny(record: BunnyRecord): ProviderRecord {
    const id = String(record.Id);
    const type = TYPES.get(record.Type);
    if (type === undefined || record.Disabled || record.Accelerated || (record.MonitorType ?? 0) !== 0 || (record.SmartRoutingType ?? 0) !== 0) {
        return { id, content: undefined };
    }
    const raw = record.Value ?? '';
    const value = {
        A: () => raw,
        AAAA: () => raw.toLowerCase(),
        CNAME: () => host(raw),
        NS: () => host(raw),
        TXT: () => raw,
        MX: () => `${record.Priority ?? 0} ${host(raw)}`,
        SRV: () => `${record.Priority ?? 0} ${record.Weight ?? 0} ${record.Port ?? 0} ${host(raw)}`,
        CAA: () => `${record.Flags ?? 0} ${record.Tag ?? ''} "${raw}"`,
    }[type]();
    return { id, content: { name: (record.Name ?? '').toLowerCase() || '@', type, ttl: record.Ttl, value } };
}

const toZone = (zone: BunnyZone): ProviderZone => ({
    id: String(zone.Id),
    domain: zone.Domain.toLowerCase(),
    nameservers: zone.CustomNameserversEnabled ? [host(zone.Nameserver1 ?? ''), host(zone.Nameserver2 ?? '')] : undefined,
    records: (zone.Records ?? []).map(fromBunny),
    signed: zone.DnsSecEnabled === true,
});

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isZone = (value: unknown): value is BunnyZone =>
    isObject(value) && typeof value['Id'] === 'number' && typeof value['Domain'] === 'string' && typeof value['CustomNameserversEnabled'] === 'boolean' && Array.isArray(value['Records']);

const TIMEOUT_MS = 15_000;
/** A zone with 1000 records took 14 s. */
const CREATE_TIMEOUT_MS = 90_000;
const PER_PAGE = 1000;
/** The control plane takes a reason of at most 1000 characters; a message may quote a long value. */
const MAX_REASON_LENGTH = 500;

export function bunnyProvider({ apiKey, baseUrl = 'https://api.bunny.net' }: { readonly apiKey: string; readonly baseUrl?: string }): DnsProvider {
    const unavailable = (reason: string) => err<ProviderError>({ kind: 'unavailable', reason });
    const call = async (method: string, path: string, body?: unknown, timeoutMs = TIMEOUT_MS): Promise<Result<unknown, ProviderError & { readonly status?: number }>> => {
        const response = await fetch(`${baseUrl}${path}`, {
            method,
            headers: { AccessKey: apiKey, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(timeoutMs),
        })
            // The body belongs to the request's deadline too.
            .then(async (answer) => ({ status: answer.status, text: await answer.text() }))
            .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
        if (typeof response === 'string') {
            return unavailable(`bunny.net cannot be reached: ${response}`);
        }
        const parsed: unknown = await Promise.resolve(response.text)
            .then((text) => (text === '' ? undefined : JSON.parse(text)))
            .catch(() => undefined);
        if (response.status >= 200 && response.status < 300) {
            return ok(parsed);
        }
        const message = isObject(parsed) && typeof parsed['Message'] === 'string' ? parsed['Message'].trim().slice(0, MAX_REASON_LENGTH) : '';
        // Only 400 is about what was sent; a wrong key, a conflict, too many requests or an outage pass.
        return response.status === 400
            ? err({ kind: 'refused', reason: message || 'refused without a reason', status: 400 })
            : err({ kind: 'unavailable', reason: `bunny.net answered ${response.status}${message === '' ? '' : `: ${message}`}`, status: response.status });
    };
    const done = async (answer: Promise<Result<unknown, ProviderError>>): Promise<Result<void, ProviderError>> => {
        const result = await answer;
        return result.ok ? ok(undefined) : result;
    };
    /** Gone already is what a deletion is for. */
    const deleted = async (path: string): Promise<Result<void, ProviderError>> => {
        const result = await call('DELETE', path);
        return result.ok || result.error.status === 404 ? ok(undefined) : result;
    };

    return {
        // At the domain itself bunny.net flattens it (decision 252).
        platformRecord: (name, ttl, ingress) => ({ name, type: 'CNAME', ttl, value: ingress }),
        listZones: async () => {
            const zones: ProviderZone[] = [];
            for (let page = 1; ; page += 1) {
                const answer = await call('GET', `/dnszone?page=${page}&perPage=${PER_PAGE}`, undefined, CREATE_TIMEOUT_MS);
                if (!answer.ok) {
                    return answer;
                }
                // Never a shorter list than there is: a zone that is missing in it would be created again.
                const body = answer.value;
                if (!isObject(body) || !Array.isArray(body['Items']) || !body['Items'].every(isZone) || typeof body['HasMoreItems'] !== 'boolean') {
                    return unavailable('bunny.net answered no list of zones');
                }
                zones.push(...body['Items'].map(toZone));
                if (!body['HasMoreItems']) {
                    return ok(zones);
                }
            }
        },
        createZone: async (domain, records) => {
            const answer = await call('POST', '/dnszone', { Domain: domain, Records: records.map(toBunny) }, CREATE_TIMEOUT_MS);
            if (!answer.ok) {
                return answer;
            }
            return isZone(answer.value) ? ok(toZone(answer.value)) : unavailable('bunny.net answered no zone');
        },
        setNameservers: (zoneId, nameservers) =>
            done(
                call('POST', `/dnszone/${zoneId}`, {
                    CustomNameserversEnabled: true,
                    Nameserver1: nameservers[0],
                    Nameserver2: nameservers[1],
                }),
            ),
        // Asked again it answers the same key; switched off and on it makes another (ADR-0026, "Checks").
        signZone: async (zoneId) => {
            const answer = await call('POST', `/dnszone/${zoneId}/dnssec`);
            if (!answer.ok) {
                return answer;
            }
            const key = answer.value;
            return isObject(key) && key['Enabled'] === true && typeof key['PublicKey'] === 'string' && typeof key['Algorithm'] === 'number' && typeof key['Flags'] === 'number'
                ? ok(`${key['Flags']} 3 ${key['Algorithm']} ${key['PublicKey']}`)
                : unavailable('bunny.net answered no DNSSEC key');
        },
        unsignZone: (zoneId) => done(call('DELETE', `/dnszone/${zoneId}/dnssec`)),
        deleteZone: (zoneId) => deleted(`/dnszone/${zoneId}`),
        createRecord: (zoneId, record) => done(call('PUT', `/dnszone/${zoneId}/records`, toBunny(record))),
        updateRecord: (zoneId, recordId, record) => done(call('POST', `/dnszone/${zoneId}/records/${recordId}`, { Id: Number(recordId), ...toBunny(record) })),
        deleteRecord: (zoneId, recordId) => deleted(`/dnszone/${zoneId}/records/${recordId}`),
    };
}
