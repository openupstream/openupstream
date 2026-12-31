import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Resolver } from 'node:dns/promises';
import { err, ok } from '../result.js';
import { type MailDns, lookUpRecords, mailDns, mailHostReport } from './check.js';
import { dmarcNames, isDmarc, mailDomainRecords } from './records.js';

const mail = { id: '7d2f6a0e-0000-4000-8000-000000000001', domain: 'shop.example', bounceLabel: 'bounce' };
const HOST = 'mail.test';

const dns = (cnames: Record<string, string[] | null>, txts: Record<string, string[] | null> = {}): MailDns => ({
    cname: async (name) => (cnames[name] === null ? err('ETIMEOUT') : ok(cnames[name] ?? [])),
    txt: async (name) => (txts[name] === null ? err('ETIMEOUT') : ok(txts[name] ?? [])),
});

const dkim = {
    'oup1._domainkey.shop.example': [`${mail.id}.oup1.dkim.mail.test`],
    'oup2._domainkey.shop.example': [`${mail.id}.oup2.dkim.mail.test`],
};

test('the records of a Mail domain: two DKIM CNAMEs of its own, and the optional ones', () => {
    const records = mailDomainRecords(mail, HOST, { dkim1: 'found', dkim2: 'missing', bounce: 'unchecked', dmarc: 'found' });
    assert.deepEqual(
        records.map(({ type, name, value, required, state }) => [type, name, value, required, state]),
        [
            ['CNAME', 'oup1._domainkey.shop.example', `${mail.id}.oup1.dkim.mail.test`, true, 'found'],
            ['CNAME', 'oup2._domainkey.shop.example', `${mail.id}.oup2.dkim.mail.test`, true, 'missing'],
            ['CNAME', 'bounce.shop.example', 'bounce.mail.test', false, 'unchecked'],
            ['TXT', '_dmarc.shop.example', 'v=DMARC1; p=none', false, 'found'],
        ],
    );
});

test('a lookup tells found, missing and different apart', async () => {
    assert.deepEqual(await lookUpRecords(dns({ ...dkim, 'bounce.shop.example': ['elsewhere.example'] }), HOST, mail), {
        ok: true,
        value: { dkim1: 'found', dkim2: 'found', bounce: 'different', dmarc: 'missing' },
    });
    // The records of another claim of the same domain are not this one's.
    const other = await lookUpRecords(dns(dkim), HOST, { ...mail, id: '7d2f6a0e-0000-4000-8000-000000000002' });
    assert.ok(other.ok);
    assert.equal(other.value.dkim1, 'different');
});

test('an outage at a DKIM record is an error, at an optional one it leaves that open', async () => {
    assert.deepEqual(await lookUpRecords(dns({ ...dkim, 'oup2._domainkey.shop.example': null }), HOST, mail), { ok: false, error: 'ETIMEOUT' });
    const optional = await lookUpRecords(dns({ ...dkim, 'bounce.shop.example': null }, { '_dmarc.shop.example': null }), HOST, mail);
    assert.deepEqual(optional, { ok: true, value: { dkim1: 'found', dkim2: 'found', bounce: undefined, dmarc: undefined } });
});

test('a DMARC policy counts at the domain and above it', async () => {
    assert.deepEqual(dmarcNames('a.shop.example'), ['_dmarc.a.shop.example', '_dmarc.shop.example']);
    const long = dmarcNames(`${'a.'.repeat(100)}shop.example`);
    assert.equal(long.length, 8);
    assert.deepEqual([long[0], long.at(-1)], [`_dmarc.${'a.'.repeat(100)}shop.example`, '_dmarc.shop.example']);
    assert.equal(isDmarc('v=DMARC1; p=reject'), true);
    assert.equal(isDmarc('v=DMARC10; p=reject'), false);
    assert.equal(isDmarc('v=spf1 -all'), false);
    const found = await lookUpRecords(dns({}, { '_dmarc.shop.example': ['v=DMARC1; p=none'] }), HOST, { ...mail, domain: 'a.shop.example' });
    assert.ok(found.ok);
    assert.equal(found.value.dmarc, 'found');
});

test('the resolver: names are normalized, no record is an answer, anything else an outage', async () => {
    const resolver = (answer: string[] | string): Resolver =>
        ({ resolveCname: async () => (typeof answer === 'string' ? Promise.reject(Object.assign(new Error('failed'), { code: answer })) : answer) }) as unknown as Resolver;
    assert.deepEqual(await mailDns(resolver(['A.Example.'])).cname('x'), { ok: true, value: ['a.example'] });
    assert.deepEqual(await mailDns(resolver('ENODATA')).cname('x'), { ok: true, value: [] });
    assert.deepEqual(await mailDns(resolver('ESERVFAIL')).cname('x'), { ok: false, error: 'ESERVFAIL' });
});

test('the installation\'s wildcard records, looked up below the wildcard', async () => {
    const keys = [{ selector: 'oup1', publicKey: 'AAA' }, { selector: 'oup2', publicKey: 'BBB' }] as const;
    const report = await mailHostReport(dns({}, { 'check.oup1.dkim.mail.test': ['v=DKIM1; k=rsa; p=AAA'], 'check.oup2.dkim.mail.test': null }), HOST, keys);
    assert.deepEqual(report.records, [
        { type: 'TXT', name: '*.oup1.dkim.mail.test', value: 'v=DKIM1; k=rsa; p=AAA', state: 'found' },
        { type: 'TXT', name: '*.oup2.dkim.mail.test', value: 'v=DKIM1; k=rsa; p=BBB', state: 'unknown' },
    ]);
});
