import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseZoneFile, ttlOf, writeZoneFile } from './zone-file.js';

const DOMAIN = 'example.com';
const parsed = (text: string) => {
    const result = parseZoneFile(text, DOMAIN, 'ingress.apps.openupstream.test');
    assert.ok(result.ok, JSON.stringify(result));
    return result.value;
};
const short = (text: string) => parsed(text).records.map(({ name, type, ttl, value }) => `${name} ${ttl} ${type} ${value}`);

test('a file as BIND writes it: directives, blank owners, parentheses, comments, names relative to the origin', () => {
    const { skipped } = parsed('@ IN SOA ns1 host ( 1 7200\n 900 1209600 86400 ) ; numbers\n@ IN NS ns1.old.example.\nx IN HTTPS 1 . alpn=h2\n');
    assert.deepEqual(skipped.map(({ line }) => line), [1, 3, 4]);
    assert.deepEqual(
        short(`$TTL 1h
$ORIGIN example.com.
@       IN      MX 10 mail          ; the mail server
        IN      TXT "v=spf1 -all"
www  300 IN A 203.0.113.7
     IN 300 A 203.0.113.8
$ORIGIN dev.example.com.
*       CNAME   www.example.com.
_sip._tcp SRV 1 2 5060 @
`),
        [
            '@ 3600 MX 10 mail.example.com',
            '@ 3600 TXT v=spf1 -all',
            'www 300 A 203.0.113.7',
            'www 300 A 203.0.113.8',
            '*.dev 3600 CNAME www.example.com',
            '_sip._tcp.dev 3600 SRV 1 2 5060 dev.example.com',
        ],
    );
});

test('text: strings joined, escapes, semicolons and parentheses in quotes', () => {
    assert.deepEqual(short('@ TXT "v=DKIM1; k=rsa; " "p=(ab\\"c\\\\d)" \n@ TXT plain\\032x\n'), ['@ 300 TXT v=DKIM1; k=rsa; p=(ab"c\\d)', '@ 300 TXT plain x']);
});

test("bunny.net's own export: the class before a TTL with a unit, Windows line ends", () => {
    assert.deepEqual(short(';A records\r\nwww.example.com.    IN    5m    A    1.1.2.2\r\n\r\nm.example.com.   IN    5m    MX   0    mx.host.com.\r\n'), [
        'www 300 A 1.1.2.2',
        'm 300 MX 0 mx.host.com',
    ]);
});

test('every problem is named with its line, and none is guessed at', () => {
    const lines = (text: string) => {
        const result = parseZoneFile(text, DOMAIN, 'ingress.apps.openupstream.test');
        return result.ok ? [] : result.error.map(({ line }) => line);
    };
    assert.deepEqual(lines('www A 203.0.113.7\nwww A nonsense\n\nwww.example.org. A 203.0.113.7\n'), [2, 4]);
    assert.deepEqual(lines('$INCLUDE other.zone\n$GENERATE 1-9 a$ A 203.0.113.$\n'), [1, 2]);
    assert.deepEqual(lines('ok A 203.0.113.7\n@ TXT "open\n'), [2]);
    assert.deepEqual(lines('@ MX ( 10 mail\n'), [1]);
    assert.deepEqual(lines('@ MX 10 mail )\n'), [1]);
    assert.deepEqual(lines('  A 203.0.113.7\n'), [1]);
    assert.deepEqual(lines('www\n'), [1]);
});

test('an exported zone reads back as it was', () => {
    const records = [
        { name: '@', type: 'A', ttl: 60, value: '203.0.113.7' },
        { name: '@', type: 'CAA', ttl: 300, value: '0 issue "ca.example; policy=\\x"' },
        { name: '@', type: 'MX', ttl: 300, value: '10 mail.example.com' },
        { name: 'nomail', type: 'MX', ttl: 300, value: '0 .' },
        { name: '_pop3._tcp', type: 'SRV', ttl: 300, value: '0 0 0 .' },
        { name: '_dkim', type: 'TXT', ttl: 300, value: `quo"te \\ ; ${'x'.repeat(600)}` },
        { name: '_sip._tcp', type: 'SRV', ttl: 300, value: '1 2 5060 sip.example.org' },
        { name: 'www', type: 'CNAME', ttl: 300, value: 'shop.example.org' },
    ] as const;
    assert.deepEqual(parsed(writeZoneFile(DOMAIN, records)).records.map(({ line: _, ...record }) => record), records);
});

test('TTLs with units', () => {
    assert.deepEqual(['300', '5m', '1h30m', '1W', 'x', '5', ''].map(ttlOf), [300, 300, 5400, 604_800, undefined, 5, undefined]);
});

test("a TTL out of bounds becomes the nearest allowed one, such as Cloudflare's 1 for automatic", () => {
    assert.deepEqual(short('www.example.com.\t1\tIN\tA\t203.0.113.7 ; cf_tags=cf-proxied:true\nold 9w A 203.0.113.7\n'), ['www 60 A 203.0.113.7', 'old 604800 A 203.0.113.7']);
});

test('the root as origin, as BIND writes it for the name of the zone itself', () => {
    assert.deepEqual(short('$ORIGIN .\nexample.com 300 IN MX 10 mail.example.com\n$ORIGIN example.com.\nwww A 203.0.113.7\n'), ['@ 300 MX 10 mail.example.com', 'www 300 A 203.0.113.7']);
});
