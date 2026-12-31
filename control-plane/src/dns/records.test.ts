import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DnsRecordInput } from '@openupstream/sdk';
import { type CheckedRecord, certificateBlockers, checkRecord, conflictWith, mergedRecords, pointingOf, relativeName } from './records.js';

const DOMAIN = 'example.com';
const checked = (input: DnsRecordInput) => {
    const record = checkRecord(input, DOMAIN, 'ingress.apps.openupstream.test');
    return record.ok ? record.value.value : `refused: ${record.error}`;
};
const record = (name: string, type: CheckedRecord['type'], value: string): CheckedRecord => ({ name, type, ttl: 300, value });

test('names are taken relative to the domain, in full with a trailing dot', () => {
    for (const [name, relative] of [['@', '@'], ['example.com.', '@'], ['WWW', 'www'], ['www.example.com.', 'www'], ['*.dev', '*.dev'], ['*', '*'], ['_sip._tcp', '_sip._tcp']] as const) {
        assert.deepEqual(relativeName(name, DOMAIN), { ok: true, value: relative }, name);
    }
    for (const name of ['', 'www.example.com', 'example.com', 'www.example.org.', 'notexample.com.', 'a.*.b', '-a', 'a..b', 'a b', 'ü', `${'a'.repeat(64)}`]) {
        assert.equal(relativeName(name, DOMAIN).ok, false, name);
    }
});

test('values are brought to one form', () => {
    assert.equal(checked({ name: '@', type: 'A', value: ' 203.0.113.7 ' }), '203.0.113.7');
    assert.equal(checked({ name: '@', type: 'AAAA', value: '2001:DB8:0:0:0:0:0:1' }), '2001:db8::1');
    assert.equal(checked({ name: 'www', type: 'CNAME', value: 'Shop.Example.org.' }), 'shop.example.org');
    assert.equal(checked({ name: '@', type: 'MX', value: '010  mail.example.com.' }), '10 mail.example.com');
    assert.equal(checked({ name: '_sip._tcp', type: 'SRV', value: '1 2 5060 sip.example.com' }), '1 2 5060 sip.example.com');
    assert.equal(checked({ name: '@', type: 'MX', value: '0 .' }), '0 .');
    assert.equal(checked({ name: '_pop3._tcp', type: 'SRV', value: '0 0 0 .' }), '0 0 0 .');
    assert.equal(checked({ name: '@', type: 'CAA', value: '0 ISSUE letsencrypt.org' }), '0 issue "letsencrypt.org"');
    assert.equal(checked({ name: '@', type: 'CAA', value: '0 issue ";"' }), '0 issue ";"');
    assert.equal(checked({ name: '@', type: 'TXT', value: 'v=spf1 -all' }), 'v=spf1 -all');
    assert.equal(checked({ name: 'dev', type: 'NS', value: 'ns1.example.org' }), 'ns1.example.org');
});

test('what is no record is refused', () => {
    for (const input of [
        { name: '@', type: 'A', value: '999.1.1.1' },
        { name: '@', type: 'A', value: '2001:db8::1' },
        { name: '@', type: 'AAAA', value: 'fe80::1%eth0' },
        { name: 'www', type: 'CNAME', value: 'shop' },
        { name: 'www', type: 'CNAME', value: '203.0.113.7' },
        { name: '@', type: 'CNAME', value: 'shop.example.org' },
        { name: '@', type: 'NS', value: 'ns1.example.org' },
        { name: '@', type: 'MX', value: 'mail.example.com' },
        { name: '@', type: 'MX', value: '10 .' },
        { name: 'www', type: 'CNAME', value: '.' },
        { name: '@', type: 'MX', value: '65536 mail.example.com' },
        { name: '@', type: 'SRV', value: '1 2 sip.example.com' },
        { name: '@', type: 'CAA', value: '1 issue x' },
        { name: '@', type: 'CAA', value: '0 issue ""' },
        { name: '@', type: 'TXT', value: '' },
        { name: '@', type: 'TXT', value: 'a\nb' },
        { name: '@', type: 'TXT', value: 'x'.repeat(2049) },
        { name: '@', type: 'A', value: '203.0.113.7', ttl: 59 },
        { name: '@', type: 'A', value: '203.0.113.7', ttl: 604_801 },
    ] as const) {
        assert.match(checked(input), /^refused: /, JSON.stringify(input).slice(0, 80));
    }
});

test('a CNAME stands alone at its name; the same record is there once', () => {
    const a = record('www', 'A', '203.0.113.7');
    assert.equal(conflictWith(a, [record('www', 'A', '203.0.113.8'), record('www', 'TXT', 'x')]), undefined);
    assert.match(conflictWith(a, [{ ...a, ttl: 60 }]) ?? '', /already/);
    assert.match(conflictWith(a, [record('www', 'CNAME', 'x.example.org')]) ?? '', /is a CNAME/);
    assert.match(conflictWith(record('www', 'CNAME', 'x.example.org'), [a]) ?? '', /has other records/);
    assert.equal(conflictWith(record('app', 'CNAME', 'x.example.org'), [a]), undefined);
});

test("a subdomain's records replace what the domain had at and below its name, the delegation first of all", () => {
    const merged = mergedRecords(
        DOMAIN,
        [record('@', 'A', '203.0.113.1'), record('app', 'NS', 'ns1.oupdns.net'), record('old.app', 'A', '203.0.113.2'), record('myapp', 'A', '203.0.113.3')],
        { domain: 'app.example.com', records: [record('@', 'A', '203.0.113.9'), record('*.dev', 'A', '203.0.113.8')] },
    );
    assert.deepEqual(merged.map(({ name, value }) => `${name} ${value}`), ['@ 203.0.113.1', 'myapp 203.0.113.3', 'app 203.0.113.9', '*.dev.app 203.0.113.8']);
});

test("the closest name's CAA records decide whether Let's Encrypt may issue the certificate", () => {
    const caa = (name: string, value: string): CheckedRecord => ({ name, type: 'CAA', ttl: 300, value });
    const values = (name: string, ...records: CheckedRecord[]) => certificateBlockers(name, records).map((record) => record.value);
    const other = '0 issue "digicert.com"';
    const ours = '0 issue "letsencrypt.org"';
    assert.deepEqual(values('www'), []);
    assert.deepEqual(values('www', caa('@', other)), [other]);
    assert.deepEqual(values('@', caa('@', other), caa('@', ours)), []);
    assert.deepEqual(values('a.shop', caa('@', other), caa('shop', ours)), []);
    assert.deepEqual(values('a.shop', caa('@', ours), caa('shop', other)), [other]);
    assert.deepEqual(values('www', caa('shop', other), caa('w', other)), []);
    // Nothing about issuing for a plain name, and it ends the search.
    assert.deepEqual(values('a.shop', caa('@', other), caa('shop', '0 issuewild ";"'), caa('shop', '0 iodef "mailto:a@example.com"')), []);
    for (const value of ['0 issue ";"', '0 issue "letsencrypt.org; validationmethods=dns-01"', '0 issue "letsencrypt.org; accounturi=https://acme-v02.api.letsencrypt.org/acme/acct/1"', '0 issue "letsencrypt.org; broken"']) {
        assert.deepEqual(values('www', caa('@', value)), [value]);
    }
    assert.deepEqual(values('www', caa('@', '0 issue "letsencrypt.org;validationmethods=dns-01,http-01"')), []);
    // A critical tag Let's Encrypt does not know stops it whatever else is there.
    assert.deepEqual(values('www', caa('@', ours), caa('@', '128 tbs "x"'), caa('@', '0 later "x"')), ['128 tbs "x"']);
    // Handed to other nameservers: these records are not answered there.
    assert.deepEqual(values('x.dev', caa('@', other), { name: 'dev', type: 'NS', ttl: 300, value: 'ns1.example.org' }), []);
});

test('the closest wildcard with an address answers for a name without records', () => {
    const at = (name: string, type: CheckedRecord['type'], value: string): CheckedRecord => ({ name, type, ttl: 300, value });
    const records = [at('*', 'A', '203.0.113.1'), at('*.eu', 'CNAME', 'old.example.org'), at('*.us', 'MX', '10 mail.example.org')];
    const wildcard = (name: string, ...more: CheckedRecord[]) => pointingOf(name, [...records, ...more]).wildcard.map((record) => record.name);
    assert.deepEqual([wildcard('www'), wildcard('a.eu'), wildcard('a.b.eu'), wildcard('a.us'), wildcard('@')], [['*'], ['*.eu'], ['*.eu'], ['*'], []]);
    assert.deepEqual(wildcard('www', at('www', 'TXT', 'x')), []);
    assert.deepEqual(wildcard('www', at('www', 'PLATFORM', 'ingress.example.net')), []);
});
