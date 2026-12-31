/**
 * Which nameservers a domain is delegated to, asked of the zone above it
 * (ARCHITECTURE.md, decision 246; ADR-0026): the proof by delegation, and
 * whether a published zone is in use. Its DS records are the zone above's
 * too, and asked the same way.
 *
 * A resolver does not answer this: it asks the domain's own nameservers,
 * and before the zone is published those know nothing. So the parent's
 * nameservers are asked directly, and only a referral counts, the NS
 * records in the authority section. NS records in the answer section come
 * from a zone of the domain itself, which at a shared DNS provider anyone
 * may have made without the parent delegating to it.
 *
 * Over TCP: an answer cannot be forged without seeing the connection, and
 * none is cut short. The parent of a subdomain belongs to the customer, so
 * its nameservers are reached at public addresses only.
 */
import { randomInt } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { connect } from 'node:net';
import { AUTHORITATIVE_ANSWER, type Packet, decode, streamEncode } from 'dns-packet';
import { isForbiddenAddress } from '../registry.js';
import { type Result, err, ok } from '../result.js';

/** The names of the nameservers `domain` is delegated to, lowercase; none when it is not delegated. */
export type DelegationLookup = (domain: string) => Promise<Result<string[], string>>;

/** The DS records the zone above has for `domain`: key tag, algorithm, digest type and digest; with their TTL there. */
export interface DsRecords {
    readonly records: string[];
    readonly ttl: number;
}

export type DsLookup = (domain: string) => Promise<Result<DsRecords, string>>;

export interface DelegationDeps {
    /** The NS records of a name as public DNS has them; none when it has none of its own, as with a CNAME. */
    readonly nameserversOf: (name: string) => Promise<Result<string[], string>>;
    readonly addressesOf: (host: string) => Promise<readonly string[]>;
    /** Sends one DNS message to port 53 and answers the reply. */
    readonly exchange: (address: string, message: Buffer) => Promise<Result<Buffer, string>>;
}

const NO_RECORDS = new Set(['ENOTFOUND', 'ENODATA']);
const TIMEOUT_MS = 3_000;
/** The parent's nameservers all answer the same; more are tried only when one does not answer. */
const MAX_SERVERS = 3;
const MAX_REPLY_BYTES = 65_535;

const normal = (name: string): string => name.toLowerCase().replace(/\.$/, '');

/** The reply to our question, or why it is of no use. */
function answered(reply: Buffer, id: number, type: 'NS' | 'DS', domain: string): Result<Packet, string> {
    const packet = (() => {
        try {
            return decode(reply);
        } catch {
            return undefined;
        }
    })();
    const question = packet?.questions?.[0];
    if (packet === undefined || packet.type !== 'response' || packet.id !== id || question?.type !== type || normal(question.name) !== domain) {
        return err('not a reply to the question');
    }
    // decode puts the response code's name here, which its types leave out.
    const rcode = (packet as { rcode?: string }).rcode;
    if (rcode !== 'NOERROR' && rcode !== 'NXDOMAIN') {
        return err(`the nameserver answered ${rcode ?? 'without a code'}`);
    }
    return ok(packet);
}

/** The referral for `domain` in a reply, none for an authoritative "no such delegation", or why the reply is of no use. */
export function referralIn(reply: Buffer, id: number, domain: string): Result<string[], string> {
    const packet = answered(reply, id, 'NS', domain);
    return packet.ok
        ? ok((packet.value.authorities ?? []).flatMap((record) => (record.type === 'NS' && normal(record.name) === domain ? [normal(record.data)] : [])))
        : packet;
}

/** The DS records in a reply of the zone above, whose own they are; only a nameserver of it can say that there are none. */
export function dsRecordsIn(reply: Buffer, id: number, domain: string): Result<DsRecords, string> {
    const packet = answered(reply, id, 'DS', domain);
    if (!packet.ok) {
        return packet;
    }
    if (((packet.value.flags ?? 0) & AUTHORITATIVE_ANSWER) === 0) {
        return err('the nameserver is not one of the zone above');
    }
    const found = (packet.value.answers ?? []).flatMap((record) => (record.type === 'DS' && normal(record.name) === domain ? [record] : []));
    return ok({
        records: found.map(({ data }) => `${data.keyTag} ${data.algorithm} ${data.digestType} ${data.digest.toString('hex').toUpperCase()}`).sort(),
        ttl: Math.max(0, ...found.map((record) => record.ttl ?? 0)),
    });
}

/** Asks the nameservers of the zone above `domain`, one after another until one gives an answer that `read` can use. */
const askAbove =
    <T>(deps: DelegationDeps, type: 'NS' | 'DS', read: (reply: Buffer, id: number, domain: string) => Result<T, string>) =>
    async (domain: string): Promise<Result<T, string>> => {
        // The closest name above that is a zone; `com` at the latest.
        const labels = domain.split('.');
        let servers: string[] = [];
        for (let cut = 1; cut < labels.length && servers.length === 0; cut += 1) {
            const found = await deps.nameserversOf(labels.slice(cut).join('.'));
            if (!found.ok) {
                return found;
            }
            servers = found.value;
        }
        let problem = 'no zone above it has nameservers';
        for (const server of servers.slice(0, MAX_SERVERS)) {
            const address = (await deps.addressesOf(server)).find((candidate) => !isForbiddenAddress(candidate));
            if (address === undefined) {
                problem = `${server} has no public address`;
                continue;
            }
            const id = randomInt(65_536);
            const reply = await deps.exchange(address, streamEncode({ type: 'query', id, flags: 0, questions: [{ type, name: domain }] }));
            const found = reply.ok ? read(reply.value, id, domain) : reply;
            if (found.ok) {
                return found;
            }
            problem = `${server}: ${found.error}`;
        }
        return err(problem);
    };

export const delegationLookup = (deps: DelegationDeps): DelegationLookup => askAbove(deps, 'NS', referralIn);
export const dsLookup = (deps: DelegationDeps): DsLookup => askAbove(deps, 'DS', dsRecordsIn);

/** One DNS message over TCP: two bytes of length, then the message, both ways. */
const tcpExchange = (address: string, message: Buffer): Promise<Result<Buffer, string>> =>
    new Promise((resolve) => {
        const chunks: Buffer[] = [];
        const socket = connect({ host: address, port: 53 });
        const finish = (result: Result<Buffer, string>) => {
            clearTimeout(timer);
            socket.destroy();
            resolve(result);
        };
        // One deadline for all of it: a server that trickles bytes does not hold the request.
        const timer = setTimeout(() => finish(err('timed out')), TIMEOUT_MS);
        socket.on('connect', () => socket.write(message));
        socket.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            const received = Buffer.concat(chunks);
            if (received.length >= 2 && received.length >= received.readUInt16BE(0) + 2) {
                finish(ok(received.subarray(2, received.readUInt16BE(0) + 2)));
            } else if (received.length > MAX_REPLY_BYTES + 2) {
                finish(err('too long an answer'));
            }
        });
        socket.on('error', (error) => finish(err((error as NodeJS.ErrnoException).code ?? error.message)));
        socket.on('close', () => finish(err('closed without an answer')));
    });

type Lookups = Pick<Resolver, 'resolveCname' | 'resolveNs' | 'resolve4' | 'resolve6'>;

/** A lookup's names, none when the name or such records do not exist. */
const namesOf = (lookup: Promise<string[]>): Promise<Result<string[], string>> =>
    lookup.then(
        (names) => ok(names.map(normal)),
        (error: NodeJS.ErrnoException) => (NO_RECORDS.has(error.code ?? '') ? ok([]) : err(error.code ?? String(error))),
    );

export const delegationDeps = (resolver: Lookups = new Resolver({ timeout: 2_000, tries: 2 })): DelegationDeps => ({
    // The resolver follows a CNAME to the nameservers of its target, whose
    // owner could then answer for a domain below the name. A CNAME is no zone.
    nameserversOf: async (name) => {
        const alias = await namesOf(resolver.resolveCname(name));
        return !alias.ok ? alias : alias.value.length > 0 ? ok([]) : namesOf(resolver.resolveNs(name));
    },
    // IPv4 first: a node may have no IPv6 route.
    addressesOf: async (host) => [...(await resolver.resolve4(host).catch(() => [])), ...(await resolver.resolve6(host).catch(() => []))],
    exchange: tcpExchange,
});
