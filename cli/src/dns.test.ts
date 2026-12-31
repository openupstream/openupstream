import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DnsRecord, DnsZone, Dnssec } from '@openupstream/sdk';
import { deleteWarning, dnssecReport, formatRecords, formatZones, importReport, parseTtl, recordMeant, recordPlace, recordType, recordValue, zoneAdvice } from './dns.js';

const at = '2026-12-31T08:00:00.000Z';
const now = new Date(at);
const NAMESERVERS = ['ns1.oupdns.net', 'ns2.oupdns.eu'];
const OFF: Dnssec = { signing: 'off', dsRecord: null, parent: null, cachedUntil: null };
const DS = { keyTag: 60124, algorithm: 13, digestType: 2, digest: 'AB01', flags: 257, publicKey: 'a2V5', enterFrom: '2027-01-02T08:00:00.000Z' };

const zone = (over: Partial<DnsZone> = {}): DnsZone => ({
    id: 'z',
    projectId: 'p',
    domain: 'example.com',
    verification: { state: 'verified', verifiedAt: at, by: 'txt' },
    nameservers: NAMESERVERS,
    publication: { state: 'published', reason: null },
    delegation: { state: 'active', nameservers: NAMESERVERS, checkedAt: at },
    dnssec: OFF,
    recordCount: 2,
    createdAt: at,
    ...over,
});
const pending = (over: Partial<DnsZone> = {}): DnsZone =>
    zone({
        verification: { state: 'pending', txtRecord: { name: '_openupstream.example.com', value: 'openupstream-x' }, nameservers: ['x.ns1.oupdns.net', 'x.ns2.oupdns.eu'] },
        publication: null,
        delegation: null,
        dnssec: null,
        ...over,
    });
const elsewhere = (over: Partial<DnsZone> = {}): DnsZone => zone({ delegation: { state: 'elsewhere', nameservers: ['ns.old.example'], checkedAt: at }, ...over });
const record = (type: DnsRecord['type'], name: string, value: string, over: Partial<DnsRecord> = {}): DnsRecord => ({ id: `${type}${value}`, type, name, value, ttl: 300, state: 'applied', reason: null, createdAt: at, ...over });

test('a record is named in full, and its domain is the closest one', () => {
    const zones = [zone(), zone({ id: 'app', domain: 'app.example.com' })];
    const place = (name: string, domain?: string) => {
        const found = recordPlace(zones, name, domain, 'shop');
        return found.ok ? [found.value.zone.domain, found.value.name] : found.error;
    };
    assert.deepEqual(place('WWW.example.com.'), ['example.com', 'www']);
    assert.deepEqual(place('example.com'), ['example.com', '@']);
    assert.deepEqual(place('*.example.com'), ['example.com', '*']);
    assert.deepEqual(place('api.app.example.com'), ['app.example.com', 'api']);
    assert.deepEqual(place('api.app.example.com', 'example.com'), ['example.com', 'api.app']);
    assert.match(String(place('www')), /www is not in example\.com or app\.example\.com; give the full name, as in www\.example\.com/);
    assert.match(String(place('www.notexample.com')), /is not in/);
    assert.match(String(place('www.example.com', 'other.com')), /has no DNS for other\.com/);
    assert.equal(recordPlace([], 'www.example.com', undefined, 'shop').ok, false);
});

test('the type and the value come after the name', () => {
    assert.deepEqual(recordType('mx'), { ok: true, value: 'MX' });
    assert.match(String((recordType('203.0.113.7') as { error?: string }).error), /order is <name> <type> <value>/);
    assert.equal(recordType(undefined).ok, false);
    assert.deepEqual(recordValue('MX', ['10', 'mail.example.com']), { ok: true, value: '10 mail.example.com' });
    assert.deepEqual(recordValue('PLATFORM', []), { ok: true, value: undefined });
    assert.equal(recordValue('PLATFORM', ['x']).ok, false);
    assert.equal(recordValue('A', []).ok, false);
    assert.deepEqual([parseTtl('60'), parseTtl(undefined)], [{ ok: true, value: 60 }, { ok: true, value: undefined }]);
    assert.equal(parseTtl('5m').ok, false);
});

test('one record is meant by name and type, by its value only where there are several', () => {
    const records = [record('A', 'www', '203.0.113.7'), record('MX', '@', '10 a.example.com'), record('MX', '@', '20 b.example.com'), record('CAA', '@', '0 issue "letsencrypt.org"')];
    const meant = (name: string, type: DnsRecord['type'], value?: string) => {
        const found = recordMeant(records, { name, type, value }, 'example.com');
        return found.ok ? found.value.value : found.error;
    };
    assert.equal(meant('www', 'A'), '203.0.113.7');
    assert.match(meant('www', 'A', '203.0.113.8'), /no record www\.example\.com A has that value; there is:\n {2}www\.example\.com A 203\.0\.113\.7/);
    assert.match(meant('@', 'MX'), /example\.com MX has 2 records; give the value too/);
    assert.equal(meant('@', 'MX', '20 B.example.com.'), '20 b.example.com');
    assert.equal(meant('@', 'CAA', '0 issue letsencrypt.org'), '0 issue "letsencrypt.org"');
    assert.match(meant('api', 'A'), /there is no record api\.example\.com A/);
});

test('records are listed in full, with what the nameservers do not have', () => {
    const records = [record('A', '@', '203.0.113.7'), record('TXT', 'x', 'hi', { state: 'waiting' }), record('A', 'y', '203.0.113.8', { state: 'refused', reason: 'no' })];
    const lines = formatRecords(records, zone());
    assert.match(lines[0] ?? '', /^example\.com +300 {2}A +203\.0\.113\.7$/);
    assert.match(lines[1] ?? '', /not at the nameservers yet/);
    assert.match(lines[2] ?? '', /refused by the nameservers: no/);
    assert.ok(formatRecords(records, pending()).every((line) => !line.includes('nameservers')));
    assert.deepEqual(formatZones([zone({ recordCount: 1 })])[0]?.replace(/ +/, ' '), 'example.com in use, 1 record');
});

test('the advice says what is left to do, records first', () => {
    const start = zoneAdvice(pending({ recordCount: 0 }));
    assert.match(start[0] ?? '', /no records yet/);
    assert.match(start[1] ?? '', /oup dns verify example\.com\n {2}TXT {4}_openupstream\.example\.com {3}openupstream-x/);
    assert.match(start[2] ?? '', /nothing uses yet.*\n {2}x\.ns1\.oupdns\.net/s);
    assert.match(zoneAdvice(elsewhere()).join(), /Set these nameservers.*\n {2}ns1\.oupdns\.net\n {2}ns2\.oupdns\.eu/s);
    const foreign: Dnssec = { ...OFF, parent: { state: 'other', records: ['1 8 2 AB'], checkedAt: at } };
    assert.match(zoneAdvice(elsewhere({ dnssec: foreign }))[0] ?? '', /DS record of another DNS provider.*before you change the nameservers/);
    assert.match(zoneAdvice(zone({ dnssec: foreign }))[0] ?? '', /does not resolve for everyone/);
    assert.match(zoneAdvice(zone({ delegation: { state: 'partly', nameservers: [], checkedAt: at } }))[0] ?? '', /Leave only these/);
    const publishing = zoneAdvice(elsewhere({ publication: { state: 'waiting', reason: null } })).join();
    assert.match(publishing, /Change nothing at its registrar before/);
    assert.ok(!publishing.includes('ns1.oupdns.net'));
    assert.match(zoneAdvice(zone({ publication: { state: 'waiting', reason: null }, verification: { state: 'verified', verifiedAt: at, by: 'delegation' } })).join(), /in use then/);
    assert.deepEqual(zoneAdvice(zone()), []);
});

test('DNSSEC: the DS record, when to enter it, and when signing may stop', () => {
    const report = (dnssec: Partial<Dnssec>, at = now) => dnssecReport(zone({ dnssec: { ...OFF, signing: 'on', dsRecord: DS, ...dnssec } }), at).join('\n');
    assert.match(report({}), /Enter it at the registrar from 2027-01-02 08:00 UTC on, not before.*example\.com\. DS 60124 13 2 AB01.*flags 257, protocol 3, algorithm 13, public key\n {2}a2V5/s);
    assert.match(report({}, new Date('2027-01-03T00:00:00Z')), /Enter it at the registrar:\n/);
    assert.match(report({ dsRecord: { ...DS, enterFrom: null } }), /Do not enter it/);
    assert.match(report({ parent: { state: 'ours', records: [], checkedAt: at } }), /delete that DS record/);
    assert.match(report({ cachedUntil: '2027-01-01T08:00:00.000Z' }), /may keep it until 2027-01-01 08:00 UTC/);
    assert.match(report({ signing: 'starting', dsRecord: null }), /being switched on/);
    assert.match(report({ signing: 'off', dsRecord: null }), /oup dns dnssec on example\.com/);
    assert.match(dnssecReport(pending(), now).join(), /not verified yet/);
});

test('deleting a domain in use says what stops, and the DS record first', () => {
    assert.match(deleteWarning(zone()), /e-mail included.*--confirm example\.com$/);
    assert.match(deleteWarning(zone({ dnssec: { ...OFF, parent: { state: 'ours', records: [], checkedAt: at } } })), /delete that first/);
    assert.equal(importReport({ added: 1, unchanged: 2, skipped: [{ line: 3, reason: 'the SOA' }] }, 'example.com'), 'Added 1 record to example.com; 2 it had already.\nLeft out:\n  line 3: the SOA');
});

test('a TXT value is one text, with or without the quotes dig prints', () => {
    assert.deepEqual(recordValue('TXT', ['v=spf1 -all']), { ok: true, value: 'v=spf1 -all' });
    assert.deepEqual(recordValue('TXT', ['"v=DKIM1; p=AAA" "BBB"']), { ok: true, value: 'v=DKIM1; p=AAABBB' });
    assert.equal(recordValue('TXT', ['v=DKIM1; p=AAA', 'BBB']).ok, false);
});
