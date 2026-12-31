import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AUTHORITATIVE_ANSWER, type Packet, decode, encode, streamDecode } from 'dns-packet';
import { err, ok } from '../result.js';
import { type DelegationDeps, delegationDeps, delegationLookup, dsLookup, dsRecordsIn, referralIn } from './delegation.js';

const ns = (name: string, data: string) => ({ type: 'NS', name, data }) as const;
const reply = (packet: Packet, domain = 'example.com'): Buffer => encode({ type: 'response', questions: [{ type: 'NS', name: domain }], ...packet });

test('only a referral counts: NS records in the authority section, for the domain itself', () => {
    assert.deepEqual(referralIn(reply({ id: 7, authorities: [ns('Example.com', 'NS1.oupdns.net'), ns('example.com', 'ns2.oupdns.eu')] }), 7, 'example.com'), ok(['ns1.oupdns.net', 'ns2.oupdns.eu']));
    // From a zone of the domain itself, which the parent need not have delegated to.
    assert.deepEqual(referralIn(reply({ id: 7, answers: [ns('example.com', 'ns1.oupdns.net')] }), 7, 'example.com'), ok([]));
    assert.deepEqual(referralIn(reply({ id: 7, authorities: [ns('com', 'a.gtld-servers.net')] }), 7, 'example.com'), ok([]));
});

test('a reply that is none is of no use', () => {
    assert.equal(referralIn(reply({ id: 8 }), 7, 'example.com').ok, false);
    assert.equal(referralIn(reply({ id: 7 }, 'example.org'), 7, 'example.com').ok, false);
    assert.equal(referralIn(Buffer.from('not dns'), 7, 'example.com').ok, false);
    assert.equal(referralIn(encode({ type: 'query', id: 7, questions: [{ type: 'NS', name: 'example.com' }] }), 7, 'example.com').ok, false);
    // Response code 5, REFUSED; 3, NXDOMAIN, says there is no such delegation.
    assert.deepEqual(referralIn(reply({ id: 7, flags: 5 }), 7, 'example.com'), err('the nameserver answered REFUSED'));
    assert.deepEqual(referralIn(reply({ id: 7, flags: 3 }), 7, 'example.com'), ok([]));
});

const deps = (overrides: Partial<DelegationDeps> = {}) => {
    const asked: string[] = [];
    const lookup = delegationLookup({
        nameserversOf: async (name) => ok(name === 'com' ? ['a.gtld.test', 'b.gtld.test'] : []),
        addressesOf: async (host) => [host.startsWith('a.') ? '198.51.100.1' : '198.51.100.2'],
        exchange: async (address, message) => {
            asked.push(address);
            const query = streamDecode(message);
            return ok(encode({ type: 'response', id: query.id ?? 0, questions: query.questions ?? [], authorities: [ns('example.com', 'ns1.oupdns.net')] }));
        },
        ...overrides,
    });
    return { lookup, asked };
};

test('the closest zone above is asked, and the next nameserver when one does not answer', async () => {
    const { lookup, asked } = deps();
    assert.deepEqual(await lookup('example.com'), ok(['ns1.oupdns.net']));
    assert.deepEqual(asked, ['198.51.100.1']);
    const second = deps({ exchange: async (address, message) => (address.endsWith('.1') ? err('timed out') : ok(encode({ type: 'response', id: decode(message.subarray(2)).id ?? 0, questions: [{ type: 'NS', name: 'example.com' }] }))) });
    assert.deepEqual(await second.lookup('example.com'), ok([]));
});

test("a nameserver at a private address is never reached: a subdomain's parent is the customer's", async () => {
    const { lookup, asked } = deps({ addressesOf: async () => ['10.43.0.10', '127.0.0.1'] });
    assert.deepEqual(await lookup('example.com'), err('b.gtld.test has no public address'));
    assert.deepEqual(asked, []);
});

test('a failed lookup of the parent is an error, not "not delegated"', async () => {
    assert.deepEqual(await deps({ nameserversOf: async () => err('ETIMEOUT') }).lookup('example.com'), err('ETIMEOUT'));
});

test("a CNAME is no zone: its target's nameservers are not the parent's", async () => {
    const failing = (code: string) => Promise.reject(Object.assign(new Error(code), { code }));
    const { nameserversOf } = delegationDeps({
        resolveCname: (name) => (name === 'www.victim.test' ? Promise.resolve(['shop.attacker.test']) : failing(name === 'down.test' ? 'ETIMEOUT' : 'ENODATA')),
        // As a resolver does, also for the alias.
        resolveNs: async (name) => [name === 'victim.test' ? 'NS.victim.test' : 'ns.attacker.test'],
        resolve4: (() => failing('ENODATA')) as never,
        resolve6: (() => failing('ENODATA')) as never,
    });
    assert.deepEqual(await nameserversOf('www.victim.test'), ok([]));
    assert.deepEqual(await nameserversOf('victim.test'), ok(['ns.victim.test']));
    assert.deepEqual(await nameserversOf('down.test'), err('ETIMEOUT'));
});

const ds = (name: string, keyTag: number, ttl = 86_400) => ({ type: 'DS', name, ttl, data: { keyTag, algorithm: 13, digestType: 2, digest: Buffer.from('ab01', 'hex') } }) as const;
const dsReply = (packet: Packet): Buffer => encode({ type: 'response', id: 7, flags: AUTHORITATIVE_ANSWER, questions: [{ type: 'DS', name: 'example.com' }], ...packet });

test("the DS records are the zone above's own answer, with their TTL", () => {
    assert.deepEqual(dsRecordsIn(dsReply({ answers: [ds('Example.com', 7), ds('example.com', 5, 60), ds('other.com', 9)] }), 7, 'example.com'), ok({ records: ['5 13 2 AB01', '7 13 2 AB01'], ttl: 86_400 }));
    assert.deepEqual(dsRecordsIn(dsReply({}), 7, 'example.com'), ok({ records: [], ttl: 0 }));
    // A server that only refers elsewhere does not know that there are none.
    assert.equal(dsRecordsIn(dsReply({ flags: 0 }), 7, 'example.com').ok, false);
    assert.equal(dsRecordsIn(reply({ id: 7, flags: AUTHORITATIVE_ANSWER }), 7, 'example.com').ok, false);
});

test('the zone above is asked for the DS records', async () => {
    const lookup = dsLookup({
        nameserversOf: async (name) => ok(name === 'com' ? ['a.gtld.test'] : []),
        addressesOf: async () => ['198.51.100.1'],
        exchange: async (_address, message) => ok(dsReply({ id: streamDecode(message).id ?? 0, answers: [ds('example.com', 7)] })),
    });
    assert.deepEqual(await lookup('example.com'), ok({ records: ['7 13 2 AB01'], ttl: 86_400 }));
});
