import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MxRecord } from 'node:dns';
import { cached } from './cache.js';
import { type MailLookups, isPublicAddress, mailRoute } from './mx.js';
import { err, ok } from '../result.js';

const failWith = (code: string) => Promise.reject(Object.assign(new Error(code), { code }));
const dns = (mx: Readonly<Record<string, MxRecord[] | string>>, hosts: Readonly<Record<string, string[] | string>>): MailLookups => {
    const answer = <T>(found: T[] | string | undefined): Promise<T[]> =>
        found === undefined ? failWith('ENOTFOUND') : typeof found === 'string' ? failWith(found) : Promise.resolve(found);
    return { resolveMx: (domain) => answer(mx[domain]), resolve4: (host) => answer(hosts[host]) };
};
const mx = (exchange: string, priority = 10): MxRecord => ({ exchange, priority });

test('the servers come in order of preference, and the first one names the destination', async () => {
    const lookups = dns(
        { 'shop.example': [mx('Backup.Other.net.', 20), mx('aspmx.l.google.com', 5)], 'gmail.com': [mx('gmail-smtp-in.l.google.com')] },
        { 'aspmx.l.google.com': ['142.250.1.1', '142.250.1.2'], 'backup.other.net': ['8.8.4.4'], 'gmail-smtp-in.l.google.com': ['142.250.1.3'] },
    );
    assert.deepEqual(await mailRoute(lookups, 'shop.example'), {
        ok: true,
        value: {
            destination: 'google.com',
            hosts: [
                { name: 'aspmx.l.google.com', address: '142.250.1.1' },
                { name: 'aspmx.l.google.com', address: '142.250.1.2' },
                { name: 'backup.other.net', address: '8.8.4.4' },
            ],
        },
    });
    const gmail = await mailRoute(lookups, 'gmail.com');
    assert.ok(gmail.ok && gmail.value.destination === 'google.com');
});

test('without MX records the domain itself takes its mail', async () => {
    const found = await mailRoute(dns({ 'small.example': 'ENODATA' }, { 'small.example': ['8.8.8.8'] }), 'small.example');
    assert.deepEqual(found, { ok: true, value: { destination: 'small.example', hosts: [{ name: 'small.example', address: '8.8.8.8' }] } });
});

test('a domain that takes no mail is a bounce, a failed lookup is not', async () => {
    const lookups = dns(
        {
            'null.example': [mx('', 0)],
            'none.example': [],
            'outage.example': 'ESERVFAIL',
            'half.example': [mx('mx.half.example')],
            'v6.example': [mx('mx.v6.example')],
        },
        { 'none.example': 'ENODATA', 'mx.half.example': 'ETIMEOUT', 'mx.v6.example': [] },
    );
    const permanent = async (domain: string) => {
        const found = await mailRoute(lookups, domain);
        return found.ok ? undefined : found.error.permanent;
    };
    assert.deepEqual(await Promise.all(['null.example', 'none.example', 'gone.example', 'outage.example', 'half.example', 'v6.example'].map(permanent)), [
        true,
        true,
        true,
        false,
        false,
        false,
    ]);
});

test('no server at a private address is ever connected to', async () => {
    for (const address of ['10.42.0.7', '127.0.0.1', '169.254.169.254', '192.168.1.1', '172.20.0.1', '100.64.0.1', '0.0.0.0', '::1']) {
        assert.equal(isPublicAddress(address), false, address);
    }
    const lookups = dns({ 'evil.example': [mx('a.example'), mx('b.example', 20)] }, { 'a.example': ['10.43.0.1'], 'b.example': ['127.0.0.1'] });
    const found = await mailRoute(lookups, 'evil.example');
    assert.ok(!found.ok && found.error.permanent);
    const mixed = await mailRoute(dns({ 'x.example': [mx('a.example')] }, { 'a.example': ['10.43.0.1', '9.9.9.9'] }), 'x.example');
    assert.deepEqual(mixed.ok && mixed.value.hosts.map((host) => host.address), ['9.9.9.9']);
});

test('an answer is remembered, one that another try may change is not', async () => {
    let asked = 0;
    const look = cached(async (key: string) => ((asked += 1), key !== 'bad' ? ok(asked) : err({ permanent: false })), 60_000, 2);
    assert.deepEqual([await look('ok'), await look('ok')], [ok(1), ok(1)]);
    await look('bad');
    await look('bad');
    assert.equal(asked, 3);
    await look('other');
    await look('another');
    await look('ok');
    assert.equal(asked, 6, 'the oldest goes when it is full');
});

test("a domain cannot pass its servers off as another provider's", async () => {
    const found = await mailRoute(
        dns({ 'evil.example': [mx('nope.google.com', 1), mx('mx.evil.example', 2)] }, { 'nope.google.com': 'ENOTFOUND', 'mx.evil.example': ['9.9.9.9'] }),
        'evil.example',
    );
    assert.ok(found.ok && found.value.destination === 'evil.example');
});
