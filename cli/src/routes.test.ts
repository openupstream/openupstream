import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Domain, Route } from '@openupstream/sdk';
import { certificateAdvice, dnsRecords, domainNamed, formatDomains, formatRoutes, hostedAdvice, hostnameOf, hostnameProblem, ingressOf, parseAddress, routeInput, routeRefusal } from './routes.js';

const base = { projectId: 'p', createdAt: '2026-11-17T00:00:00Z' };
const byDefault: Domain = { ...base, id: 'd1', kind: 'default', hostname: 'shop-k3j9x0ab.openupstream.app' };
const verified: Domain = { ...base, id: 'd2', kind: 'custom', hostname: 'www.example.com', verification: { state: 'verified', verifiedAt: '2026-11-17T00:00:00Z' } };
const pending: Domain = { ...base, id: 'd3', kind: 'custom', hostname: 'new.example.com', verification: { state: 'pending', txtRecord: { name: '_openupstream.new.example.com', value: 'tok' } } };
const domains = [byDefault, verified, pending];
const buckets = [{ id: 'b1', name: 'site' }];
const services = [
    { id: 's1', name: 'api', port: 8080 },
    { id: 's2', name: 'worker', port: null },
];

test('a hostname as pasted, and what is not one', () => {
    assert.equal(hostnameOf(' https://WWW.Example.com/docs '), 'www.example.com');
    assert.equal(hostnameOf('example.com.'), 'example.com');
    assert.equal(hostnameProblem('www.example.com'), undefined);
    assert.match(hostnameProblem('localhost') ?? '', /localhost is not a hostname/);
    assert.match(hostnameProblem('') ?? '', /that is not a hostname/);
});

test('an address names a Domain of the Project and a path; a path alone means the default Domain', () => {
    assert.deepEqual(parseAddress('www.example.com/docs', domains, 'shop'), { ok: true, value: { domain: verified, pathPrefix: '/docs' } });
    assert.deepEqual(parseAddress('https://WWW.example.com', domains, 'shop'), { ok: true, value: { domain: verified, pathPrefix: '/' } });
    assert.deepEqual(parseAddress('www.example.com/', domains, 'shop'), { ok: true, value: { domain: verified, pathPrefix: '/' } });
    assert.deepEqual(parseAddress('/api/v1', domains, 'shop'), { ok: true, value: { domain: byDefault, pathPrefix: '/api/v1' } });
    assert.deepEqual(parseAddress('/', domains, 'shop'), { ok: true, value: { domain: byDefault, pathPrefix: '/' } });
});

test('an address that names no Domain, or no path of a Route, says so', () => {
    const unknown = parseAddress('other.example.com/docs', domains, 'shop');
    assert.ok(!unknown.ok && /no Domain other\.example\.com in shop/.test(unknown.error));
    const trailing = parseAddress('www.example.com/docs/', domains, 'shop');
    assert.ok(!trailing.ok && /\/docs\/ is not a path of a Route/.test(trailing.error));
    const query = parseAddress('/docs?x=1', domains, 'shop');
    assert.ok(!query.ok);
    const word = parseAddress('docs', domains, 'shop');
    assert.ok(!word.ok && /docs is not an address.*as in \/docs/.test(word.error));
    const none = parseAddress('/docs', [verified], 'shop');
    assert.ok(!none.ok && /no default Domain/.test(none.error));
    assert.deepEqual(domainNamed(domains, 'new.example.com', 'shop'), { ok: true, value: pending });
});

const functions = [{ id: 'f1', name: 'router' }];

test('a Route goes to a Bucket, to a Service with a port or to a Function, one of the three', () => {
    assert.deepEqual(routeInput('/', { bucket: 'site' }, buckets, services, 'shop'), { ok: true, value: { pathPrefix: '/', bucketId: 'b1', spaFallback: false } });
    assert.deepEqual(routeInput('/', { bucket: 'site', spa: true }, buckets, services, 'shop'), { ok: true, value: { pathPrefix: '/', bucketId: 'b1', spaFallback: true } });
    assert.deepEqual(routeInput('/api', { service: 'api' }, buckets, services, 'shop'), { ok: true, value: { pathPrefix: '/api', serviceId: 's1' } });
    assert.deepEqual(routeInput('/', { function: 'router' }, buckets, services, 'shop', functions), { ok: true, value: { pathPrefix: '/', functionId: 'f1' } });
    const fails = (flags: Parameters<typeof routeInput>[1], pattern: RegExp) => {
        const result = routeInput('/', flags, buckets, services, 'shop', functions);
        assert.ok(!result.ok && pattern.test(result.error), result.ok ? 'ok' : result.error);
    };
    fails({}, /--bucket <name>, --service <name> or --function <name>/);
    fails({ bucket: 'site', service: 'api' }, /--bucket <name>, --service <name> or --function <name>/);
    fails({ bucket: 'site', function: 'router' }, /one thing/);
    fails({ function: 'nope' }, /no Function nope in shop; oup function deploy/);
    fails({ function: 'router', spa: true }, /--spa is for a Bucket: a Function/);
    fails({ bucket: 'nope' }, /no Bucket nope in shop/);
    fails({ service: 'nope' }, /no Service nope in shop/);
    fails({ service: 'worker' }, /has no port/);
    fails({ service: 'api', spa: true }, /--spa is for a Bucket/);
});

test('a refusal over the fallback names the flag to change', () => {
    const api = "the Bucket's other Routes have spaFallback true; every Route to a Bucket has the same";
    assert.equal(routeRefusal(api, { bucket: 'site' }), `${api}: add --spa, as on its other Routes`);
    assert.equal(routeRefusal(api.replace('true', 'false'), { bucket: 'site', spa: true }), `${api.replace('true', 'false')}: leave --spa out, as on its other Routes`);
    assert.equal(routeRefusal('the Domain has a Route at /rt', { bucket: 'site' }), 'the Domain has a Route at /rt');
});

test('Domains with their state, and the DNS records of one that is not verified', () => {
    assert.deepEqual(
        formatDomains(domains).map((line) => line.replace(/ +/g, ' ')),
        ['shop-k3j9x0ab.openupstream.app default', 'www.example.com verified', 'new.example.com not verified'],
    );
    assert.equal(ingressOf(domains), 'ingress.openupstream.app');
    assert.equal(ingressOf([verified]), undefined);
    assert.deepEqual(dnsRecords(pending, 'ingress.openupstream.app'), ['TXT    _openupstream.new.example.com   tok', 'CNAME  new.example.com   ingress.openupstream.app']);
    assert.deepEqual(dnsRecords(pending, undefined), ['TXT    _openupstream.new.example.com   tok']);
    assert.deepEqual(dnsRecords(verified, 'ingress.openupstream.app'), []);
    assert.deepEqual(dnsRecords(byDefault, 'ingress.openupstream.app'), []);
});

test("a Domain in the Project's own DNS zone says whether it points here, and what to do", () => {
    const dns = { zoneId: 'z', zone: 'example.com', delegated: true, pointsHere: true, replaced: [], wildcard: [], blockedBy: [], certificateBlockedBy: [] };
    const address = { id: 'r1', name: 'new', type: 'A' as const, value: '203.0.113.7' };
    const text = { id: 'r2', name: 'new', type: 'TXT' as const, value: 'x' };
    const cases = [
        [{ ...pending, dns }, 'not verified, starting', /within a minute or two/],
        [{ ...pending, dns: { ...dns, delegated: false } }, 'not verified, waiting for its nameservers', /once example\.com is delegated/],
        [{ ...pending, dns: { ...dns, pointsHere: false, replaced: [address] } }, 'not verified, does not point here', /To replace them, run: oup domain point new\.example\.com\n  A      new   203\.0\.113\.7/],
        [{ ...pending, dns: { ...dns, pointsHere: false, wildcard: [{ ...address, name: '*' }] } }, 'not verified, does not point here', /these wildcard records.*leave them.*\n  A      \*/],
        [{ ...pending, dns: { ...dns, pointsHere: false, replaced: [address], blockedBy: [text] } }, 'not verified, does not point here', /Delete them.*\n  TXT/],
        [{ ...verified, dns: { ...dns, pointsHere: false } }, 'verified, does not point here', /has no record/],
    ] as const;
    for (const [domain, state, advice] of cases) {
        assert.equal(formatDomains([domain as unknown as Domain])[0]?.replace(/ {2,}/g, ' '), `${domain.hostname} ${state}`);
        assert.match(hostedAdvice(domain as unknown as Domain) ?? '', advice);
    }
    assert.equal(hostedAdvice({ ...verified, dns } as Domain), undefined);
    assert.equal(hostedAdvice(pending), undefined);
    // Nothing to publish elsewhere where the zone is in use; before that the present DNS provider still can.
    assert.deepEqual(dnsRecords({ ...pending, dns } as Domain, 'ingress.openupstream.app'), []);
    assert.equal(dnsRecords({ ...pending, dns: { ...dns, delegated: false } } as Domain, 'ingress.openupstream.app').length, 2);
});

test('CAA records that block the certificate are named, with what to do', () => {
    const dns = { zoneId: 'z', zone: 'example.com', delegated: true, pointsHere: true, replaced: [], wildcard: [], blockedBy: [], certificateBlockedBy: [] };
    const caa = { id: 'r', name: '@', type: 'CAA' as const, value: '0 issue "digicert.com"' };
    const blocked: Domain = { ...verified, dns: { ...dns, certificateBlockedBy: [caa] } };
    assert.match(certificateAdvice(blocked) ?? '', /cannot get a certificate for www\.example\.com[^]*letsencrypt\.org[^]*\n  CAA    @   0 issue "digicert\.com"/);
    // Until the zone is in use, the records at the present DNS provider decide.
    assert.match(certificateAdvice({ ...blocked, dns: { ...dns, delegated: false, certificateBlockedBy: [caa] } }) ?? '', /^Once example\.com uses the platform's nameservers, the platform cannot get/);
    assert.match(formatDomains([blocked])[0] ?? '', / verified, CAA records block its certificate$/);
    assert.deepEqual([{ ...verified, dns } as Domain, verified, byDefault].map(certificateAdvice), [undefined, undefined, undefined]);
});

test('Routes by address with what they go to', () => {
    const route = (id: string, pathPrefix: string, to: Route['target']): Route => ({ id, domainId: 'd', pathPrefix, target: to, createdAt: base.createdAt });
    const routes = {
        d1: [
            route('r1', '/', { kind: 'bucket', bucketId: 'b1', spaFallback: true }),
            route('r2', '/api', { kind: 'service', serviceId: 's1' }),
            route('r4', '/de', { kind: 'function', functionId: 'f1' }),
        ],
        d3: [route('r3', '/', { kind: 'bucket', bucketId: 'gone', spaFallback: false })],
    };
    assert.deepEqual(
        formatRoutes(domains, routes, buckets, services, functions).map((line) => line.replace(/ +/g, ' ')),
        [
            'shop-k3j9x0ab.openupstream.app/ Bucket site (single-page app)',
            'shop-k3j9x0ab.openupstream.app/api Service api',
            'shop-k3j9x0ab.openupstream.app/de Function router',
            'new.example.com/ Bucket (gone) (Domain not verified)',
        ],
    );
});
