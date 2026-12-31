import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { DnsRecordRow, DnsRecordType, DnsZoneReport, DnsZoneRow } from '@openupstream/sdk';
import type { DnsReports } from '../control-plane.js';
import { err, ok } from '../result.js';
import { type FakeBunny, type FakeZone, fakeBunny } from '../testing/bunny.js';
import { bunnyProvider, fromBunny, toBunny } from './bunny.js';
import { dnsPass, parseNameservers } from './loop.js';
import { type PublishRow, reconcileDns, recordChanges } from './reconcile.js';

const NAMES = ['ns1.oupdns.test', 'ns2.oupdns.test'];
let bunny: FakeBunny;
let reported: [string, DnsZoneReport][] = [];
let gone: string[] = [];
const reports: DnsReports = {
    zone: async (id, report) => {
        reported.push([id, report]);
        return ok(undefined);
    },
    removed: async (id) => {
        gone.push(id);
        return ok(undefined);
    },
};

before(async () => {
    bunny = await fakeBunny();
});
beforeEach(() => {
    bunny.zones.clear();
    bunny.writes.length = 0;
    delete bunny.failing.match;
    [reported, gone] = [[], []];
});
after(() => bunny.close());

const record = <T extends DnsRecordType>(name: string, type: T, value: string, more: Partial<Omit<DnsRecordRow, 'type'>> = {}): DnsRecordRow & { type: T } => ({
    id: `${name} ${type} ${value}`,
    name,
    type,
    ttl: 300,
    value,
    version: 1,
    state: 'waiting',
    reason: null,
    ...more,
});
const row = (domain: string, records: DnsRecordRow[] = [], more: Partial<PublishRow> = {}): PublishRow => ({ kind: 'publish', id: domain, domain, nameservers: NAMES, state: 'waiting', reason: null, signing: null, dnskey: null, records, ...more });
const removal = (domain: string): DnsZoneRow => ({ kind: 'remove', id: `gone ${domain}`, domain });
const pass = async (rows: DnsZoneRow[]) => {
    const result = await reconcileDns(rows, bunnyProvider({ apiKey: 'test-key', baseUrl: bunny.url }), reports, NAMES);
    assert.ok(result.ok, JSON.stringify(result));
    return result.value;
};
const zoneOf = (domain: string): FakeZone | undefined => [...bunny.zones.values()].find((zone) => zone.Domain === domain);
const served = (domain: string) =>
    (zoneOf(domain)?.Records ?? [])
        .map((found) => fromBunny(found).content)
        .map((content) => (content === undefined ? 'foreign' : `${content.name} ${content.ttl} ${content.type} ${content.value}`))
        .sort();
/** The row as the control plane has it once it took the reports. */
const taken = (zone: PublishRow): PublishRow => {
    const report = reported.filter(([id]) => id === zone.id).at(-1)?.[1];
    return {
        ...zone,
        state: report?.state ?? zone.state,
        reason: report?.reason ?? null,
        dnskey: report?.dnskey === undefined ? zone.dnskey : report.dnskey,
        records: zone.records.map((one) => ({ ...one, ...report?.records.find((other) => other.id === one.id) })),
    };
};
const OURS = NAMES as [string, string];

test('every type keeps what it says on the way to bunny.net and back', () => {
    for (const [type, value] of [
        ['A', '203.0.113.7'],
        ['AAAA', '2001:db8::1'],
        ['CNAME', 'shop.example.org'],
        ['NS', 'ns1.example.org'],
        ['MX', '10 mail.example.org'],
        ['MX', '0 .'],
        ['SRV', '1 2 5060 sip.example.org'],
        ['SRV', '0 0 0 .'],
        ['CAA', '128 issue "ca.example; policy=a b"'],
        ['TXT', ' "quoted" \\ ; text '],
    ] as const) {
        const content = { name: '@', type, ttl: 300, value };
        assert.deepEqual(fromBunny({ Id: 1, ...toBunny(content) } as never).content, content, value);
    }
    assert.equal(toBunny({ name: '@', type: 'A', ttl: 60, value: '203.0.113.7' })['Name'], '');
});

test('a record that answers otherwise than it says is none of ours: switched off, accelerated, monitored, another type', () => {
    const plain = { Id: 1, Type: 0, Ttl: 300, Name: 'www', Value: '203.0.113.7' };
    for (const more of [{ Disabled: true }, { Accelerated: true }, { MonitorType: 2 }, { SmartRoutingType: 1 }, { Type: 5 }]) {
        assert.equal(fromBunny({ ...plain, ...more }).content, undefined);
    }
});

test('changes: in place where the name and type stay, doubles removed', () => {
    const present = [
        { id: '1', content: { name: 'www', type: 'A', ttl: 300, value: '203.0.113.1' } },
        { id: '2', content: { name: 'www', type: 'A', ttl: 300, value: '203.0.113.1' } },
        { id: '3', content: { name: 'www', type: 'A', ttl: 300, value: '203.0.113.2' } },
        { id: '4', content: { name: 'old', type: 'TXT', ttl: 300, value: 'x' } },
        { id: '5', content: undefined },
        { id: '6', content: { name: 'ttl', type: 'A', ttl: 300, value: '203.0.113.3' } },
        { id: '7', content: { name: 'ttl', type: 'A', ttl: 300, value: '203.0.113.4' } },
    ] as const;
    const [same, moved, added, ttl] = [
        record('www', 'A', '203.0.113.1'),
        record('www', 'A', '203.0.113.9'),
        record('new', 'A', '203.0.113.1'),
        record('ttl', 'A', '203.0.113.4', { ttl: 60 }),
    ] as const;
    const changes = recordChanges([moved, same, added, ttl], present);
    assert.deepEqual(changes.unchanged, [same]);
    // The TTL's change goes to the record with that value, not to its neighbour.
    assert.deepEqual(changes.update.map(({ id, record: { value } }) => [id, value]), [['7', '203.0.113.4'], ['2', '203.0.113.9']]);
    assert.deepEqual(changes.create, [added]);
    assert.deepEqual([...changes.remove].sort(), ['3', '4', '5', '6']);
});

test('a new zone is made with its records and our nameserver names, reported once, and then left alone', async () => {
    const zone = row('example.com', [record('@', 'MX', '10 mail.example.org'), record('www', 'A', '203.0.113.7')]);
    await pass([zone]);
    assert.deepEqual(served('example.com'), ['@ 300 MX 10 mail.example.org', 'www 300 A 203.0.113.7']);
    assert.deepEqual([zoneOf('example.com')?.Nameserver1, zoneOf('example.com')?.Nameserver2], NAMES);
    assert.deepEqual([reported.length, reported[0]?.[1].state, reported[0]?.[1].records.map(({ state }) => state)], [1, 'published', ['applied', 'applied']]);
    bunny.writes.length = 0;
    const again = await pass([taken(zone)]);
    assert.deepEqual([bunny.writes, reported.length, again.changed], [[], 1, []]);
});

test('what someone changed at bunny.net is put right', async () => {
    const zone = row('example.com', [record('www', 'A', '203.0.113.7'), record('mail', 'A', '203.0.113.8')]);
    bunny.add('example.com', [{ Type: 0, Name: 'www', Value: '192.0.2.1' }, { Type: 0, Name: 'extra', Value: '192.0.2.1' }], ['ns1.oupdns.test', 'a.ns2.oupdns.test']);
    await pass([zone]);
    assert.deepEqual(served('example.com'), ['mail 300 A 203.0.113.8', 'www 300 A 203.0.113.7']);
    assert.equal(zoneOf('example.com')?.Nameserver2, 'ns2.oupdns.test');
});

test('a platform record is a CNAME to the ingress name, at the domain itself beside others, and is left alone then', async () => {
    const INGRESS = 'ingress.apps.test';
    const platform = (name: string) => record(name, 'PLATFORM', INGRESS, { ttl: 60 });
    const zone = row('a.example', [platform('@'), record('@', 'MX', '10 mail.example.org'), record('www', 'A', '203.0.113.7')]);
    await pass([zone]);
    assert.deepEqual(served('a.example'), [`@ 300 MX 10 mail.example.org`, `@ 60 CNAME ${INGRESS}`, 'www 300 A 203.0.113.7']);
    const pointed = row('a.example', [platform('@'), record('@', 'MX', '10 mail.example.org'), platform('www')]);
    await pass([pointed]);
    assert.deepEqual(reported.at(-1)?.[1].records.map(({ id, state }) => `${id} ${state}`).filter((one) => one.startsWith('www')), [`www PLATFORM ${INGRESS} applied`]);
    bunny.writes.length = 0;
    await pass([taken(pointed)]);
    assert.deepEqual(bunny.writes, []);
});

test('a name goes from an address to a CNAME and back', async () => {
    await pass([row('example.com', [record('www', 'A', '203.0.113.7')])]);
    await pass([row('example.com', [record('www', 'CNAME', 'shop.example.org')])]);
    assert.deepEqual(served('example.com'), ['www 300 CNAME shop.example.org']);
    await pass([row('example.com', [record('www', 'A', '203.0.113.7')])]);
    assert.deepEqual(served('example.com'), ['www 300 A 203.0.113.7']);
});

test("a new TTL for a name's addresses is there after one pass, a new record among them", async () => {
    const addresses = (ttl: number, more: DnsRecordRow[] = []) =>
        row('example.com', [record('www', 'A', '203.0.113.1', { ttl }), record('www', 'A', '203.0.113.2', { ttl }), record('www', 'AAAA', '2001:db8::1', { ttl }), record('www', 'TXT', 'x'), ...more]);
    await pass([addresses(300)]);
    const changed = addresses(600, [record('www', 'AAAA', '2001:db8::2', { ttl: 600 })]);
    await pass([changed]);
    assert.deepEqual(served('example.com'), ['www 300 TXT x', 'www 600 A 203.0.113.1', 'www 600 A 203.0.113.2', 'www 600 AAAA 2001:db8::1', 'www 600 AAAA 2001:db8::2']);
    bunny.writes.length = 0;
    await pass([changed]);
    assert.deepEqual(bunny.writes, []);
});

test("a refused record is reported with bunny.net's reason, also one it left out of a new zone without a word", async () => {
    const zone = row('example.com', [record('bad', 'CNAME', 'refused.example', { version: 4 }), record('www', 'A', '203.0.113.7')]);
    const result = await pass([zone]);
    assert.deepEqual(served('example.com'), ['www 300 A 203.0.113.7']);
    assert.deepEqual(
        reported[0]?.[1].records.find(({ state }) => state === 'refused'),
        { id: 'bad CNAME refused.example', version: 4, state: 'refused', reason: 'The value is not valid.' },
    );
    assert.deepEqual(result.refused, ['example.com: 1 records']);
    // Tried again, not reported again.
    await pass([taken(zone)]);
    assert.equal(reported.length, 1);
});

test('a refusal that quotes a long value is cut to what the control plane takes', async () => {
    await pass([row('example.com', [record('t', 'TXT', `long ${'x'.repeat(2000)}`)])]);
    assert.equal(reported[0]?.[1].records[0]?.reason?.length, 500);
});

test("zones that are not the installation's are never touched, whatever the rows say", async () => {
    bunny.add('openupstream.com', [{ Type: 0, Name: '', Value: '192.0.2.1' }]);
    bunny.add('other.example', [{ Type: 0, Name: '', Value: '192.0.2.1' }], ['ns1.elsewhere.test', 'ns2.oupdns.test']);
    bunny.add('alike.example', [{ Type: 0, Name: '', Value: '192.0.2.1' }], ['xns1.oupdns.test', 'xns2.oupdns.test']);
    const result = await pass([row('openupstream.com', [record('www', 'A', '203.0.113.7')]), removal('other.example'), removal('alike.example')]);
    assert.deepEqual(bunny.writes, []);
    assert.equal(reported[0]?.[1].state, 'refused');
    assert.match(reported[0]?.[1].reason ?? '', /not this installation's/);
    assert.deepEqual([result.removed, result.unknown, gone.length], [[], [], 2]);
});

test('a zone the control plane does not know is reported and keeps answering', async () => {
    bunny.add('forgotten.example', [{ Type: 0, Name: '', Value: '192.0.2.1' }], ['abc.ns1.oupdns.test', 'abc.ns2.oupdns.test']);
    const result = await pass([]);
    assert.deepEqual([result.unknown, bunny.writes, bunny.zones.size], [['forgotten.example'], [], 1]);
});

test('a zone listed for removal is deleted, and one gone already is reported gone', async () => {
    bunny.add('old.example', [], OURS);
    const result = await pass([removal('old.example'), removal('never.example')]);
    assert.deepEqual([result.removed, gone, bunny.zones.size], [['old.example'], ['gone old.example', 'gone never.example'], 0]);
});

test('a creation cut short is taken up again, also when the records changed meanwhile, and removed when the zone is', async () => {
    bunny.failing.match = /^POST \/dnszone\/\d+$/;
    const cut = await pass([row('example.com', [record('www', 'A', '203.0.113.7')]), row('gone.example', [record('www', 'A', '203.0.113.7')])]);
    assert.deepEqual([cut.failed.length, bunny.zones.size, zoneOf('example.com')?.CustomNameserversEnabled], [2, 2, false]);
    delete bunny.failing.match;
    const result = await pass([row('example.com', [record('www', 'A', '203.0.113.9')]), removal('gone.example')]);
    assert.deepEqual([served('example.com'), zoneOf('example.com')?.Nameserver1], [['www 300 A 203.0.113.9'], NAMES[0]]);
    assert.deepEqual([result.removed, result.refused, bunny.zones.size], [['gone.example'], [], 1]);
});

test("an empty zone, or one with another installation's marker, is not taken for one of ours", async () => {
    bunny.add('empty.example');
    bunny.add('marked.example', [{ Type: 3, Name: '_openupstream-new', Value: 'ns1.other.test,ns2.other.test' }]);
    const result = await pass([row('empty.example'), row('marked.example')]);
    assert.deepEqual([result.refused.length, bunny.writes], [2, []]);
});

test('a subdomain zone that moved up goes only once the zone above is complete', async () => {
    bunny.add('app.example.com', [{ Type: 0, Name: '', Value: '203.0.113.7' }], OURS);
    const rows = [row('example.com', [record('app', 'A', '203.0.113.7')]), removal('app.example.com')];
    bunny.failing.match = /^POST \/dnszone$/;
    const failed = await pass(rows);
    assert.deepEqual([failed.removed, gone, failed.failed.length], [[], [], 1]);
    delete bunny.failing.match;
    assert.deepEqual((await pass(rows)).removed, ['app.example.com']);
    assert.deepEqual(served('example.com'), ['app 300 A 203.0.113.7']);
});

test('an outage changes no state: what is served stays published, and the change waits', async () => {
    const zone = row('example.com', [record('www', 'A', '203.0.113.7')]);
    await pass([zone]);
    const changed = { ...taken(zone), records: [record('www', 'A', '203.0.113.9', { id: 'www', version: 2 })] };
    reported = [];
    bunny.failing.match = /records/;
    const result = await pass([changed]);
    assert.deepEqual([reported, result.failed], [[], ['example.com: bunny.net answered 503']]);
    delete bunny.failing.match;
    await pass([changed]);
    assert.deepEqual(reported[0]?.[1].records, [{ id: 'www', version: 2, state: 'applied', reason: null }]);
});

test('without a listing from either side nothing is changed', async () => {
    bunny.add('example.com', [], OURS);
    const provider = bunnyProvider({ apiKey: 'test-key', baseUrl: bunny.url });
    assert.equal((await dnsPass(async () => err({ kind: 'status', status: 503, body: '' }), provider, reports, NAMES)).msg, 'cannot get the DNS zones');
    bunny.failing.match = /page=1/;
    assert.equal((await dnsPass(async () => ok([row('new.example')]), provider, reports, NAMES)).msg, 'cannot read the DNS provider');
    const wrongKey = await dnsPass(async () => ok([row('new.example')]), bunnyProvider({ apiKey: 'other', baseUrl: bunny.url }), reports, NAMES);
    assert.equal(wrongKey['error'], 'bunny.net answered 401');
    assert.deepEqual(bunny.writes, []);
});

test('every page of zones is read', async () => {
    for (const domain of ['a.example', 'b.example', 'c.example']) {
        bunny.add(domain, [], OURS);
    }
    const log = await dnsPass(async () => ok([row('c.example')]), bunnyProvider({ apiKey: 'test-key', baseUrl: bunny.url }), reports, NAMES);
    assert.deepEqual([log.msg, log['zones'], log['unknown'], bunny.writes], ['dns pass done', 1, ['a.example', 'b.example'], []]);
});

test('DNS_NAMESERVERS is two host names and nothing else', () => {
    assert.deepEqual(parseNameservers(' ns1.oupdns.net,NS2.oupdns.eu'), ['ns1.oupdns.net', 'ns2.oupdns.eu']);
    for (const value of ['', ',', 'ns1.oupdns.net', 'ns1.oupdns.net,', 'ns1.oupdns.net,net', 'a.b,a.b', 'a.b,c.d,e.f', 'a.b,.d', 'a.b,c.d.']) {
        assert.equal(parseNameservers(value), undefined, value);
    }
});

test('a zone is signed when asked for, its key reported once, and left alone then', async () => {
    const zone = row('example.com', [], { signing: 'on' });
    await pass([zone]);
    const key = reported.at(-1)?.[1].dnskey;
    assert.match(key ?? '', /^257 3 13 [A-Za-z0-9+/=]+$/);
    assert.equal(zoneOf('example.com')?.DnsSecEnabled, true);
    [bunny.writes.length, reported.length] = [0, 0];
    await pass([{ ...zone, state: 'published', dnskey: key ?? null }]);
    assert.deepEqual([bunny.writes, reported], [[], []]);
    // The report was lost: asked again, it is the same key.
    await pass([{ ...zone, state: 'published' }]);
    assert.equal(reported.at(-1)?.[1].dnskey, key);
    // Made anew at the provider, it has another.
    bunny.zones.clear();
    await pass([{ ...zone, state: 'published', dnskey: key ?? null }]);
    assert.notEqual(reported.at(-1)?.[1].dnskey, key);
});

test('signing stops when asked for, and that is told also when it had stopped before', async () => {
    const zone = row('example.com', [], { signing: 'on' });
    await pass([zone]);
    const off = { ...taken(zone), signing: 'off' as const };
    await pass([off]);
    assert.deepEqual([zoneOf('example.com')?.DnsSecEnabled, reported.at(-1)?.[1].dnskey], [false, null]);
    [bunny.writes.length, reported.length] = [0, 0];
    await pass([{ ...off, dnskey: null }]);
    assert.deepEqual([bunny.writes, reported[0]?.[1].dnskey], [[], null]);
});

test('a signed zone that nobody asked about stays signed, and its key is told', async () => {
    bunny.add('example.com', [], OURS).DnsSecEnabled = true;
    const zone = row('example.com', [], { state: 'published' });
    await pass([zone]);
    assert.equal(zoneOf('example.com')?.DnsSecEnabled, true);
    assert.match(reported[0]?.[1].dnskey ?? '', /^257 3 13 /);
});

test('signing that fails is tried again, and says nothing about the key', async () => {
    bunny.failing.match = /dnssec/;
    const result = await pass([row('example.com', [], { signing: 'on' })]);
    assert.match(result.failed[0] ?? '', /^example\.com: DNSSEC: bunny\.net answered 503/);
    assert.deepEqual(['dnskey' in (reported[0]?.[1] ?? {}), reported[0]?.[1].state], [false, 'published']);
});
