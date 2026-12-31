/**
 * bunny.net's DNS API as the operator's tests need it, over HTTP, with what
 * was seen of the real one (ADR-0026, "Checks"): a name's A and AAAA records
 * keep one TTL, and a new record takes that of its name and type,
 * records it does not take are left out of a new zone without a word, the
 * same record may be there twice.
 */
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BunnyRecord } from '../dns/bunny.js';

export interface FakeZone {
    Id: number;
    Domain: string;
    CustomNameserversEnabled: boolean;
    Nameserver1: string;
    Nameserver2: string;
    Records: BunnyRecord[];
    DnsSecEnabled: boolean;
    /** Another one each time signing is switched on. */
    key?: string;
}

export interface FakeBunny {
    readonly url: string;
    readonly zones: Map<number, FakeZone>;
    /** `METHOD path` of every request that is no reading. */
    readonly writes: string[];
    /** Answers the next requests that match with this status instead. */
    readonly failing: { match?: RegExp; status: number };
    readonly add: (domain: string, records?: Partial<BunnyRecord>[], nameservers?: [string, string]) => FakeZone;
    readonly close: () => Promise<void>;
}

const problemOf = (record: Partial<BunnyRecord>, others: readonly BunnyRecord[]): string | undefined =>
    record.Value?.startsWith('long ')
        ? `Not valid: ${record.Value}`
        : record.Value === 'refused.example' || record.Value === ''
        ? 'The value is not valid.\r'
        : others.some((other) => other.Name === record.Name && (other.Type === 2 || record.Type === 2) && record.Name !== '')
          ? 'A CNAME cannot stand beside other records.'
          : undefined;

export async function fakeBunny(): Promise<FakeBunny> {
    let nextId = 1;
    const zones = new Map<number, FakeZone>();
    const writes: string[] = [];
    const failing: { match?: RegExp; status: number } = { status: 503 };
    const put = (zone: FakeZone, record: Partial<BunnyRecord>): void => {
        const id = record.Id ?? nextId++;
        const others = zone.Records.filter((other) => other.Id !== id);
        const isAddress = (type: number | undefined) => type === 0 || type === 1;
        const shares = (other: BunnyRecord) => other.Name === record.Name && isAddress(other.Type) && isAddress(record.Type);
        const ttl = others.find((other) => shares(other) || (other.Type === record.Type && other.Name === record.Name))?.Ttl;
        const made = { Ttl: 300, Name: '', Value: '', Type: 0, ...record, Id: id, ...(record.Id === undefined && ttl !== undefined ? { Ttl: ttl } : {}) };
        zone.Records = [...others.map((other) => (shares(other) ? { ...other, Ttl: made.Ttl } : other)), made];
    };
    const add: FakeBunny['add'] = (domain, records = [], nameservers) => {
        const zone: FakeZone = {
            Id: nextId++,
            Domain: domain,
            CustomNameserversEnabled: nameservers !== undefined,
            Nameserver1: nameservers?.[0] ?? 'kiki.bunny.net',
            Nameserver2: nameservers?.[1] ?? 'coco.bunny.net',
            Records: [],
            DnsSecEnabled: false,
        };
        for (const record of records.filter((candidate) => problemOf(candidate, zone.Records) === undefined)) {
            put(zone, record);
        }
        zones.set(zone.Id, zone);
        return zone;
    };
    const answer = (method: string, path: string, body: Record<string, unknown>): { status: number; body?: unknown } => {
        const refused = (Message: string) => ({ status: 400, body: { ErrorKey: 'validation_error', Field: 'Value', Message } });
        const url = new URL(path, 'http://bunny');
        const [, , zoneId, , recordId] = url.pathname.split('/');
        if (zoneId === undefined) {
            if (method === 'GET') {
                // Two to a page, so that reading only the first is noticed.
                const page = Number(url.searchParams.get('page'));
                const all = [...zones.values()];
                return { status: 200, body: { Items: all.slice((page - 1) * 2, page * 2), HasMoreItems: all.length > page * 2 } };
            }
            const domain = String(body['Domain']);
            return [...zones.values()].some((zone) => zone.Domain === domain)
                ? refused('The DNS zone domain is already taken.')
                : { status: 201, body: add(domain, body['Records'] as Partial<BunnyRecord>[]) };
        }
        const zone = zones.get(Number(zoneId));
        if (zone === undefined) {
            return { status: 404 };
        }
        if (url.pathname.endsWith('/dnssec')) {
            const on = method === 'POST';
            const key = on ? (zone.key ?? Buffer.from(`key ${nextId++}`).toString('base64')) : undefined;
            zone.DnsSecEnabled = on;
            if (key === undefined) {
                delete zone.key;
            } else {
                zone.key = key;
            }
            return { status: 200, body: { Enabled: on, PublicKey: key ?? null, Algorithm: on ? 13 : 0, Flags: on ? 257 : 0 } };
        }
        if (!url.pathname.includes('/records')) {
            if (method === 'DELETE') {
                zones.delete(zone.Id);
                return { status: 204 };
            }
            Object.assign(zone, body);
            return { status: 200, body: zone };
        }
        if (method === 'DELETE') {
            const before = zone.Records.length;
            zone.Records = zone.Records.filter((record) => record.Id !== Number(recordId));
            return { status: zone.Records.length < before ? 204 : 404 };
        }
        const record = body as Partial<BunnyRecord>;
        const problem = problemOf(record, zone.Records.filter((other) => other.Id !== Number(recordId)));
        if (problem !== undefined) {
            return refused(problem);
        }
        put(zone, record);
        return { status: method === 'PUT' ? 201 : 204 };
    };
    const server: Server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            const [method, path] = [req.method ?? 'GET', req.url ?? '/'];
            if (method !== 'GET') {
                writes.push(`${method} ${path}`);
            }
            const text = Buffer.concat(chunks).toString();
            const reply =
                req.headers['accesskey'] !== 'test-key'
                    ? { status: 401 }
                    : failing.match?.test(`${method} ${path}`)
                      ? { status: failing.status }
                      : answer(method, path, text === '' ? {} : (JSON.parse(text) as Record<string, unknown>));
            res.writeHead(reply.status, { 'content-type': 'application/json' });
            res.end('body' in reply && reply.body !== undefined ? JSON.stringify(reply.body) : undefined);
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        zones,
        writes,
        failing,
        add,
        close: () => new Promise((resolve) => server.close(() => resolve())),
    };
}
