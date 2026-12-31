/** DNS zones through the API: what an Account may do, the two proofs, and zones that meet. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { type CustomDomain, type DnsRecord, type DnsZone, type VerifiedDnsZone, OpenUpstreamClient } from '@openupstream/sdk';
import { createApi } from '../api/app.js';
import { err, ok } from '../result.js';
import { parseKeyEncryptionKey } from '../secrets/envelope.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { fakeStorage } from '../testing/storage.js';
import { dsRecordOf } from './dnssec.js';
import { delegationsPass, dnsZoneRemoved, listDnsZoneRows, reportDnsZone } from './serving.js';

let db: TestDatabase;
/** Public DNS: TXT records by name, and what each domain is delegated to. */
const txt = new Map<string, string[]>();
const delegations = new Map<string, string[]>();
let dnsDown = false;
let delegationDown = false;
/** The DS records of each domain at the zone above, their TTL a day. */
const dsAbove = new Map<string, string[]>();
let dsDown = false;
const lookupDs = async (domain: string) => (dsDown ? err('timed out') : ok({ records: dsAbove.get(domain) ?? [], ttl: 86_400 }));
let api: ReturnType<typeof createApi>;
let deps: Parameters<typeof createApi>[0];
/** Two Projects of alice's Account and one of bob's. */
let shop: string;
let blog: string;
let other: string;
let bobsAccount: string;

const OURS = ['ns1.oupdns.test', 'ns2.oupdns.test'];
const INGRESS = 'ingress.apps.openupstream.test';
const hosting = { nameservers: OURS, zonesPerAccount: 6, recordsPerZone: 5, ingress: INGRESS };

const call = async <T = unknown>(method: string, path: string, user = 'alice', body?: unknown, via = api) => {
    const response = await via.request(path, {
        method,
        headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json().catch(() => undefined)) as T };
};
const zones = (project: string) => `/v1/projects/${project}/dns-zones`;
const userOf = (project: string) => (project === other ? 'bob' : 'alice');
const create = async (project: string, domain: string): Promise<DnsZone> => {
    const created = await call<DnsZone>('POST', zones(project), userOf(project), { domain });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body;
};
const publishTxt = (zone: DnsZone) => {
    assert.ok(zone.verification.state === 'pending');
    txt.set(zone.verification.txtRecord.name, [...(txt.get(zone.verification.txtRecord.name) ?? []), zone.verification.txtRecord.value]);
};
const verify = (zone: DnsZone) => call<VerifiedDnsZone & { error?: string }>('POST', `${zones(zone.projectId)}/${zone.id}/verify`, userOf(zone.projectId));
const verified = async (project: string, domain: string) => {
    const zone = await create(project, domain);
    publishTxt(zone);
    const answer = await verify(zone);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
};
const add = (zone: DnsZone, name: string, type: string, value: string, more = {}) =>
    call<DnsRecord & { error?: string }>('POST', `${zones(zone.projectId)}/${zone.id}/records`, userOf(zone.projectId), { name, type, value, ...more });
const recordsOf = async (zone: DnsZone) =>
    (await call<DnsRecord[]>('GET', `${zones(zone.projectId)}/${zone.id}/records`, userOf(zone.projectId))).body.map(({ name, type, value }) => `${name} ${type} ${value}`);

before(async () => {
    db = await createTestDatabase();
    const kek = parseKeyEncryptionKey('test-kek', Buffer.alloc(32, 1).toString('base64'));
    assert.ok(kek.ok);
    deps = {
        pool: db.pool,
        kube: {} as Parameters<typeof createApi>[0]['kube'],
        storage: fakeStorage(),
        kek: kek.value,
        registry: { fetch, lookup: async () => [] },
        customerDomain: 'apps.openupstream.test',
        platformDomain: 'console.openupstream.test',
        lookupTxt: async (name) => (dnsDown ? err('ETIMEOUT') : ok(txt.get(name) ?? [])),
        dns: {
            hosting,
            lookupDelegation: async (domain) => (delegationDown ? err('timed out') : ok(delegations.get(domain) ?? [])),
            lookupDs,
        },
        authenticate: async (token) => ok({ subject: token, email: `${token}@test.test`, scopes: undefined, ...(token === 'admin' ? { roles: ['admin'] } : {}) }),
    };
    api = createApi(deps);
    const accounts = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('A'), ('B') returning id`);
    const [a, b] = accounts.rows.map((row) => row.id) as [string, string];
    bobsAccount = b;
    await db.pool.query(`insert into members (account_id, auth_subject, email, role) values ($1, 'alice', 'a@test.test', 'owner'), ($2, 'bob', 'b@test.test', 'owner')`, [a, b]);
    const project = async (user: string, accountId: string, name: string) => (await call<{ id: string }>('POST', '/v1/projects', user, { accountId, name })).body.id;
    [shop, blog, other] = [await project('alice', a, 'shop'), await project('alice', a, 'blog'), await project('bob', b, 'other')];
});

beforeEach(async () => {
    await db.pool.query('delete from dns_zones');
    await db.pool.query("delete from domains where kind = 'custom'");
    await db.pool.query('delete from dns_zone_removals');
    txt.clear();
    delegations.clear();
    dsAbove.clear();
    [dnsDown, delegationDown, dsDown] = [false, false, false];
});

after(() => db.close());

test('a new zone is pending and names both proofs; nobody else sees it', async () => {
    const zone = await create(shop, 'Example.COM.');
    assert.equal(zone.domain, 'example.com');
    assert.ok(zone.verification.state === 'pending');
    const { txtRecord, nameservers } = zone.verification;
    assert.equal(txtRecord.name, '_openupstream.example.com');
    assert.match(txtRecord.value, /^[0-9a-f]{32}$/);
    assert.deepEqual(nameservers, OURS.map((name) => `${txtRecord.value}.${name}`));
    assert.deepEqual(zone.nameservers, OURS);
    assert.deepEqual((await call('GET', zones(shop))).body, [zone]);
    for (const [method, path] of [['GET', ''], ['POST', '/verify'], ['DELETE', ''], ['GET', '/records'], ['POST', '/records'], ['GET', '/zone-file'], ['POST', '/import']] as const) {
        assert.equal((await call(method, `${zones(shop)}/${zone.id}${path}`, 'bob')).status, 404, `${method} ${path}`);
        // Nor through another Project of their own.
        assert.equal((await call(method, `${zones(other)}/${zone.id}${path}`, 'bob')).status, 404, `${method} ${path}`);
    }
});

test('names of the platform, above and below, are refused; so is no domain and the same one twice', async () => {
    for (const domain of ['apps.openupstream.test', 'x.apps.openupstream.test', 'openupstream.test', 'oupdns.test', 'com', 'a b.com', '']) {
        assert.equal((await call('POST', zones(shop), 'alice', { domain })).status, 400, domain);
    }
    await create(shop, 'example.com');
    assert.equal((await call('POST', zones(shop), 'alice', { domain: 'example.com' })).status, 409);
});

test('the TXT record proves a domain, once and for good', async () => {
    const zone = await create(shop, 'example.com');
    const early = await verify(zone);
    assert.equal(early.status, 409);
    assert.match(early.body.error ?? '', /no TXT record _openupstream\.example\.com/);
    publishTxt(zone);
    const answer = await verify(zone);
    assert.equal(answer.status, 200);
    assert.ok(answer.body.verification.state === 'verified' && answer.body.verification.by === 'txt');
    assert.deepEqual([answer.body.nameservers, answer.body.merged], [OURS, []]);
    txt.clear();
    assert.equal((await verify(zone)).status, 200);
});

test("the delegation to the zone's own names proves it too, also while the domain's TXT cannot be asked", async () => {
    const zone = await create(shop, 'new.example');
    assert.ok(zone.verification.state === 'pending');
    dnsDown = true;
    // To our shared names it proves nothing: they are everybody's.
    delegations.set('new.example', OURS);
    assert.equal((await verify(zone)).status, 409);
    // Nor when another nameserver answers beside them.
    delegations.set('new.example', [...zone.verification.nameservers, 'ns.elsewhere.test']);
    assert.equal((await verify(zone)).status, 409);
    delegations.set('new.example', zone.verification.nameservers);
    const answer = await verify(zone);
    assert.equal(answer.status, 200);
    assert.ok(answer.body.verification.state === 'verified' && answer.body.verification.by === 'delegation');
    assert.deepEqual(answer.body.nameservers, zone.verification.nameservers);
});

test('DNS that cannot be asked is 503; a failed delegation lookup does not stop a TXT proof', async () => {
    const zone = await create(shop, 'example.com');
    [dnsDown, delegationDown] = [true, true];
    assert.equal((await verify(zone)).status, 503);
    dnsDown = false;
    publishTxt(zone);
    assert.equal((await verify(zone)).status, 200);
});

test('a domain that changes hands: a TXT record takes it only from a zone it is not delegated to', async () => {
    const old = await verified(shop, 'example.com');
    const next = await create(other, 'example.com');
    publishTxt(next);
    delegations.set('example.com', OURS);
    assert.equal((await verify(next)).status, 409);
    // Not knowing is not "not delegated".
    delegationDown = true;
    assert.equal((await verify(next)).status, 503);
    delegationDown = false;
    delegations.set('example.com', ['ns.elsewhere.test']);
    assert.equal((await verify(next)).status, 200);
    // The old zone is pending again, and its old TXT record, if still there, proves nothing.
    const after = (await call<DnsZone>('GET', `${zones(shop)}/${old.id}`)).body;
    assert.equal(after.verification.state, 'pending');
    assert.equal((await verify(after)).status, 409);
});

test('a delegation takes it over from any zone', async () => {
    await verified(shop, 'example.com');
    const next = await create(other, 'example.com');
    assert.ok(next.verification.state === 'pending');
    delegations.set('example.com', next.verification.nameservers);
    assert.equal((await verify(next)).status, 200);
});

test("verifying a domain moves the Project's subdomain zone into it", async () => {
    const app = await verified(shop, 'app.example.com');
    await add(app, '@', 'A', '203.0.113.9');
    await add(app, 'api', 'CNAME', 'x.example.org');
    const zone = await create(shop, 'example.com');
    await add(zone, 'www', 'A', '203.0.113.1');
    await add(zone, 'app', 'NS', OURS[0] ?? '');
    // Nothing moves before the domain is proven.
    assert.equal((await recordsOf(app)).length, 2);
    publishTxt(zone);
    const answer = await verify(zone);
    assert.deepEqual([answer.status, answer.body.merged, answer.body.recordCount], [200, ['app.example.com'], 3]);
    assert.deepEqual(await recordsOf(zone), ['api.app CNAME x.example.org', 'app A 203.0.113.9', 'www A 203.0.113.1']);
    assert.equal((await call('GET', `${zones(shop)}/${app.id}`)).status, 404);
    // From now on the subdomain is part of the domain.
    const again = await call<{ error: string }>('POST', zones(shop), 'alice', { domain: 'app.example.com' });
    assert.equal(again.status, 409);
    assert.match(again.body.error, /has the DNS zone example\.com/);
});

test('a move that would not fit changes nothing', async () => {
    const app = await verified(shop, 'app.example.com');
    const zone = await create(shop, 'example.com');
    for (const n of [1, 2, 3]) {
        await add(app, `a${n}`, 'A', '203.0.113.1');
        await add(zone, `b${n}`, 'A', '203.0.113.1');
    }
    publishTxt(zone);
    const answer = await verify(zone);
    assert.equal(answer.status, 409);
    assert.match(answer.body.error ?? '', /would have 6; a DNS zone holds at most 5/);
    assert.deepEqual([(await recordsOf(app)).length, (await recordsOf(zone)).length], [3, 3]);
});

test('a subdomain is not moved below a name that the domain hands to other nameservers', async () => {
    const app = await verified(shop, 'app.dev.example.com');
    const zone = await create(shop, 'example.com');
    const ns = await add(zone, 'dev', 'NS', 'ns.elsewhere.test');
    publishTxt(zone);
    const answer = await verify(zone);
    assert.equal(answer.status, 409);
    assert.match(answer.body.error ?? '', /NS records of dev\.example\.com/);
    assert.equal((await call('GET', `${zones(shop)}/${app.id}`)).status, 200);
    await call('DELETE', `${zones(shop)}/${zone.id}/records/${ns.body.id}`);
    assert.deepEqual((await verify(zone)).body.merged, ['app.dev.example.com']);
});

test('zones of two Projects never lie below one another, not even of one Account', async () => {
    await verified(shop, 'app.example.com');
    for (const project of [blog, other]) {
        const above = await create(project, 'example.com');
        publishTxt(above);
        assert.equal((await verify(above)).status, 409);
        const below = await create(project, 'dev.app.example.com');
        publishTxt(below);
        assert.equal((await verify(below)).status, 409);
        // A name that only ends alike is another domain.
        const alike = await create(project, `${project === blog ? 'my' : 'our'}app.example.com`);
        publishTxt(alike);
        assert.equal((await verify(alike)).status, 200);
    }
});

test('two verified at the same moment do not overlap', async () => {
    const [above, below] = [await create(blog, 'example.com'), await create(shop, 'app.example.com')];
    [above, below].forEach(publishTxt);
    const answers = await Promise.all([verify(above), verify(below)]);
    assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 409]);
});

test('records: created, replaced and deleted, in their one form and checked against each other', async () => {
    const zone = await create(shop, 'example.com');
    const created = await add(zone, 'www.example.com.', 'MX', '10 Mail.Example.com.');
    assert.equal(created.status, 201);
    assert.deepEqual([created.body.name, created.body.ttl, created.body.value], ['www', 300, '10 mail.example.com']);
    assert.equal((await add(zone, 'www', 'MX', '10 mail.example.com')).status, 409);
    assert.equal((await add(zone, 'www', 'CNAME', 'x.example.org')).status, 409);
    assert.equal((await add(zone, 'www', 'A', 'nonsense')).status, 400);
    assert.equal((await add(zone, 'www', 'PTR', 'x.example.org')).status, 400);
    const path = `${zones(shop)}/${zone.id}/records/${created.body.id}`;
    // Itself does not stand in its way.
    const replaced = await call<DnsRecord>('PUT', path, 'alice', { name: 'www', type: 'CNAME', value: 'x.example.org', ttl: 600 });
    assert.deepEqual([replaced.status, replaced.body.id, replaced.body.type, replaced.body.ttl], [200, created.body.id, 'CNAME', 600]);
    assert.equal((await call('PUT', path, 'bob', { name: 'www', type: 'A', value: '203.0.113.7' })).status, 404);
    assert.equal((await call('DELETE', path)).status, 204);
    assert.equal((await call('DELETE', path)).status, 404);
});

test("a record is reached through its own zone only, and a zone's limit holds under concurrency", async () => {
    const [one, two] = [await create(shop, 'one.example'), await create(shop, 'two.example')];
    const record = (await add(one, 'www', 'A', '203.0.113.7')).body;
    const path = `${zones(shop)}/${two.id}/records/${record.id}`;
    assert.equal((await call('PUT', path, 'alice', { name: 'www', type: 'A', value: '203.0.113.8' })).status, 404);
    assert.equal((await call('DELETE', path)).status, 404);
    const answers = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => add(one, `n${n}`, 'A', '203.0.113.7')));
    assert.equal(answers.filter(({ status }) => status === 201).length, 4);
});

test('a zone file is imported whole or not at all, and exported', async () => {
    const zone = await create(shop, 'example.com');
    await add(zone, 'www', 'A', '203.0.113.7');
    const importing = (zoneFile: string) => call<{ added: number; unchanged: number; skipped: unknown[]; error: string; problems: { line: number }[] }>('POST', `${zones(shop)}/${zone.id}/import`, 'alice', { zoneFile });
    const refused = await importing('mail A 203.0.113.8\nwww CNAME x.example.org.\nbad A x\n');
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.body.problems.map(({ line }) => line), [3]);
    assert.deepEqual((await importing('mail A 203.0.113.8\nwww CNAME x.example.org.\n')).body.problems.map(({ line }) => line), [2]);
    assert.equal((await recordsOf(zone)).length, 1);
    const imported = await importing('@ NS ns.old.example.\nwww A 203.0.113.7\nmail 600 A 203.0.113.8\nmail A 203.0.113.8\n');
    assert.deepEqual([imported.status, imported.body.added, imported.body.unchanged, imported.body.skipped.length], [200, 1, 2, 1]);
    assert.equal((await importing([1, 2, 3, 4].map((n) => `n${n} A 203.0.113.7`).join('\n'))).status, 409);
    const { zoneFile } = (await call<{ zoneFile: string }>('GET', `${zones(shop)}/${zone.id}/zone-file`)).body;
    assert.match(zoneFile, /^mail\.example\.com\.\t600\tIN\tA\t203\.0\.113\.8$/m);
    assert.equal((await importing('x'.repeat(2_100_000))).status, 413);
});

test('a verified zone is deleted only with its domain named, and a Project only without zones', async () => {
    const pending = await create(shop, 'pending.example');
    const zone = await verified(shop, 'example.com');
    assert.equal((await call('DELETE', `/v1/projects/${shop}`)).status, 409);
    const path = `${zones(shop)}/${zone.id}`;
    assert.equal((await call('DELETE', path)).status, 409);
    assert.equal((await call('DELETE', `${path}?confirm=example.org`)).status, 409);
    assert.equal((await call('DELETE', `${path}?confirm=example.com`)).status, 204);
    assert.equal((await call('DELETE', `${zones(shop)}/${pending.id}`)).status, 204);
    const spare = await call<{ id: string }>('POST', '/v1/projects', 'bob', { accountId: bobsAccount, name: 'spare' });
    assert.equal((await call('DELETE', `/v1/projects/${spare.body.id}`, 'bob')).status, 202);
    assert.equal((await call('POST', zones(spare.body.id), 'bob', { domain: 'late.example' })).status, 404);
});

test("an Account's limit counts every zone of its Projects; an admin raises it; a Hold stops new ones", async () => {
    const answers = await Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map((n) => call('POST', zones(n % 2 === 0 ? shop : blog), 'alice', { domain: `d${n}.example` })));
    assert.equal(answers.filter(({ status }) => status === 201).length, 6);
    await create(other, 'example.org');
    const path = `/v1/admin/accounts/${bobsAccount}/dns-zone-limit`;
    assert.equal((await call('PUT', path, 'bob', { limit: 100 })).status, 403);
    assert.equal((await call('PUT', path, 'admin', { limit: -1 })).status, 400);
    assert.equal((await call('PUT', path, 'admin', { limit: 1 })).status, 200);
    assert.equal((await call('POST', zones(other), 'bob', { domain: 'more.example' })).status, 409);
    assert.equal((await call('PUT', path, 'admin', { limit: null })).status, 200);
    await db.pool.query(`insert into account_holds (account_id, reason) values ($1, 'payment-method')`, [bobsAccount]);
    assert.equal((await call('POST', zones(other), 'bob', { domain: 'more.example' })).status, 402);
    await db.pool.query('delete from account_holds');
    assert.equal((await call('POST', zones(other), 'bob', { domain: 'more.example' })).status, 201);
});

test('without nameserver names the installation has no DNS zones', async () => {
    const { dns: _, ...without } = deps;
    const plain = createApi(without);
    for (const path of ['', '/3f0c1c5e-0000-4000-8000-000000000000/records']) {
        assert.equal((await call('GET', `${zones(shop)}${path}`, 'alice', undefined, plain)).status, 503, path);
    }
    assert.equal((await call('GET', `/v1/projects/${shop}/domains`, 'alice', undefined, plain)).status, 200);
});

test('the SDK speaks the same paths', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = ((input: string, init?: RequestInit) => api.request(input.replace('http://api.test', ''), init)) as typeof fetch;
    try {
        const client = new OpenUpstreamClient({ baseUrl: 'http://api.test', token: 'alice' });
        const zone = await client.createDnsZone(shop, { domain: 'example.com' });
        assert.ok(zone.ok);
        const record = await client.createDnsRecord(shop, zone.value.id, { name: '@', type: 'A', value: '203.0.113.7' });
        assert.ok(record.ok);
        assert.ok((await client.updateDnsRecord(shop, zone.value.id, record.value.id, { name: '@', type: 'A', value: '203.0.113.8' })).ok);
        assert.ok((await client.importDnsZone(shop, zone.value.id, { zoneFile: 'www A 203.0.113.7' })).ok);
        const file = await client.exportDnsZone(shop, zone.value.id);
        assert.match(file.ok ? file.value.zoneFile : '', /203\.0\.113\.8/);
        const listed = await client.listDnsRecords(shop, zone.value.id);
        assert.equal(listed.ok && listed.value.length, 2);
        assert.ok((await client.deleteDnsRecord(shop, zone.value.id, record.value.id)).ok);
        publishTxt(zone.value);
        assert.ok((await client.verifyDnsZone(shop, zone.value.id)).ok);
        assert.equal((await client.deleteDnsZone(shop, zone.value.id)).ok, false);
        assert.ok((await client.getDnsZone(shop, zone.value.id)).ok);
        assert.ok((await client.deleteDnsZone(shop, zone.value.id, 'example.com')).ok);
        const zonesLeft = await client.listDnsZones(shop);
        assert.deepEqual(zonesLeft.ok && zonesLeft.value, []);
    } finally {
        globalThis.fetch = original;
    }
});

const rowsNow = () => listDnsZoneRows(db.pool, hosting);
const published = async (domain: string) => {
    const row = (await rowsNow()).find((candidate) => candidate.kind === 'publish' && candidate.domain === domain);
    assert.ok(row?.kind === 'publish');
    return row;
};
const removals = async () => (await rowsNow()).flatMap((row) => (row.kind === 'remove' ? [row.domain] : []));
const zoneNow = async (zone: DnsZone) => (await call<DnsZone>('GET', `${zones(zone.projectId)}/${zone.id}`, userOf(zone.projectId))).body;
const recordsNow = async (zone: DnsZone) => (await call<DnsRecord[]>('GET', `${zones(zone.projectId)}/${zone.id}/records`, userOf(zone.projectId))).body;

test('the operator gets verified zones only, with the nameserver names that prove or serve them', async () => {
    const pending = await create(shop, 'pending.example');
    assert.deepEqual([pending.publication, pending.delegation], [null, null]);
    const zone = await verified(shop, 'example.com');
    await add(zone, 'www', 'A', '203.0.113.7');
    const own = await create(shop, 'new.example');
    assert.ok(own.verification.state === 'pending');
    delegations.set('new.example', own.verification.nameservers);
    await verify(own);
    assert.deepEqual((await rowsNow()).map((row) => row.domain), ['example.com', 'new.example']);
    assert.deepEqual((await published('new.example')).nameservers, own.verification.nameservers);
    const row = await published('example.com');
    assert.deepEqual([row.nameservers, row.state, row.records.map(({ name, state, version }) => [name, state, version])], [OURS, 'waiting', [['www', 'waiting', 1]]]);
    assert.deepEqual((await zoneNow(zone)).publication, { state: 'waiting', reason: null });
});

test('a report shows on the zone and its records; one about an older version of a record does not', async () => {
    const zone = await verified(shop, 'example.com');
    const [www, bad] = [(await add(zone, 'www', 'A', '203.0.113.7')).body, (await add(zone, 'bad', 'A', '203.0.113.8')).body];
    await reportDnsZone(db.pool, hosting, zone.id, {
        state: 'published',
        reason: null,
        records: [
            { id: www.id, version: 1, state: 'applied', reason: null },
            { id: bad.id, version: 1, state: 'refused', reason: 'not valid' },
        ],
    });
    assert.deepEqual((await zoneNow(zone)).publication, { state: 'published', reason: null });
    assert.deepEqual((await recordsNow(zone)).map(({ name, state, reason }) => [name, state, reason]), [['bad', 'refused', 'not valid'], ['www', 'applied', null]]);
    const path = `${zones(shop)}/${zone.id}/records/${bad.id}`;
    const changed = await call<DnsRecord>('PUT', path, 'alice', { name: 'bad', type: 'A', value: '203.0.113.9' });
    assert.deepEqual([changed.body.state, changed.body.reason], ['waiting', null]);
    await reportDnsZone(db.pool, hosting, zone.id, { state: 'published', reason: null, records: [{ id: bad.id, version: 1, state: 'applied', reason: null }] });
    assert.equal((await recordsNow(zone)).find(({ id }) => id === bad.id)?.state, 'waiting');
    assert.equal((await published('example.com')).records.find(({ id }) => id === bad.id)?.version, 2);
    // Another zone's record is not reached through this one.
    const other = await verified(shop, 'other.example');
    await reportDnsZone(db.pool, hosting, other.id, { state: 'published', reason: null, records: [{ id: bad.id, version: 2, state: 'applied', reason: null }] });
    assert.equal((await recordsNow(zone)).find(({ id }) => id === bad.id)?.state, 'waiting');
});

test('records of one name and type, and its A with its AAAA, have one TTL, and those it changes are applied again', async () => {
    const zone = await verified(shop, 'example.com');
    const first = (await add(zone, 'www', 'A', '203.0.113.1', { ttl: 600 })).body;
    await reportDnsZone(db.pool, hosting, zone.id, { state: 'published', reason: null, records: [{ id: first.id, version: 1, state: 'applied', reason: null }] });
    // Without a TTL it takes theirs, and theirs stays applied.
    assert.equal((await add(zone, 'www', 'A', '203.0.113.2')).body.ttl, 600);
    assert.equal((await recordsNow(zone))[0]?.state, 'applied');
    await add(zone, 'www', 'TXT', 'x');
    assert.equal((await add(zone, 'www', 'A', '203.0.113.3', { ttl: 60 })).body.ttl, 60);
    assert.deepEqual((await recordsNow(zone)).map(({ type, ttl, state }) => [type, ttl, state]), [['A', 60, 'waiting'], ['A', 60, 'waiting'], ['A', 60, 'waiting'], ['TXT', 300, 'waiting']]);
    await call('POST', `${zones(shop)}/${zone.id}/import`, 'alice', { zoneFile: 'www 900 A 203.0.113.4\n' });
    assert.deepEqual(new Set((await recordsNow(zone)).filter(({ type }) => type === 'A').map(({ ttl }) => ttl)), new Set([60]));
    // bunny.net keeps a name's A and AAAA records on one TTL.
    await call('DELETE', `${zones(shop)}/${zone.id}/records/${first.id}`);
    const six = (await add(zone, 'www', 'AAAA', '2001:db8::1')).body;
    assert.equal(six.ttl, 60);
    const ttls = async () => [...new Set((await recordsNow(zone)).map(({ type, ttl }) => `${type} ${ttl}`))].sort();
    const put = (body: object) => call<DnsRecord>('PUT', `${zones(shop)}/${zone.id}/records/${six.id}`, 'alice', { name: 'www', type: 'AAAA', ...body });
    await put({ value: '2001:db8::1', ttl: 900 });
    assert.deepEqual(await ttls(), ['A 900', 'AAAA 900', 'TXT 300']);
    // A change of the value alone leaves the TTL that they share.
    assert.equal((await put({ value: '2001:db8::2' })).body.ttl, 900);
    assert.deepEqual(await ttls(), ['A 900', 'AAAA 900', 'TXT 300']);
});

test('what goes at the provider is what was recorded to go: deleted, merged and released zones, until verified again', async () => {
    const pending = await create(shop, 'pending.example');
    await call('DELETE', `${zones(shop)}/${pending.id}`);
    assert.deepEqual(await removals(), []);
    const zone = await verified(shop, 'gone.example');
    await call('DELETE', `${zones(shop)}/${zone.id}?confirm=gone.example`);
    await verified(shop, 'app.example.com');
    await verified(shop, 'example.com');
    assert.deepEqual(await removals(), ['app.example.com', 'gone.example']);
    // Its Account comes back before the operator got to it.
    txt.clear();
    await verified(shop, 'gone.example');
    assert.deepEqual(await removals(), ['app.example.com']);
    const [row] = (await rowsNow()).filter((candidate) => candidate.kind === 'remove');
    await dnsZoneRemoved(db.pool, row?.id ?? '');
    assert.deepEqual(await removals(), []);
});

test("a domain that changes hands is published from the new zone, and the old one's records wait again", async () => {
    const old = await verified(shop, 'example.com');
    const www = (await add(old, 'www', 'A', '203.0.113.7')).body;
    await reportDnsZone(db.pool, hosting, old.id, { state: 'published', reason: null, records: [{ id: www.id, version: 1, state: 'applied', reason: null }] });
    const next = await verified(other, 'example.com');
    assert.deepEqual([(await published('example.com')).id, await removals()], [next.id, []]);
    assert.deepEqual([(await zoneNow(old)).publication, (await recordsNow(old))[0]?.state], [null, 'waiting']);
});

test('an admin takes a zone from its Project: pending again with another token, and no longer served', async () => {
    const zone = await verified(shop, 'example.com');
    const release = (user: string, domain: string) => call<{ projectId: string }>('POST', '/v1/admin/dns-zones/release', user, { domain });
    assert.equal((await release('alice', 'example.com')).status, 403);
    assert.equal((await release('admin', 'nobody.example')).status, 404);
    const released = await release('admin', 'example.com');
    assert.deepEqual([released.status, released.body.projectId, await removals()], [200, shop, ['example.com']]);
    assert.equal((await zoneNow(zone)).verification.state, 'pending');
    // The old TXT record proves nothing any more.
    assert.equal((await verify(zone)).status, 409);
});

test('the delegation is asked of public DNS and shown; a failed lookup leaves what was known', async () => {
    const zone = await verified(shop, 'example.com');
    assert.deepEqual((await zoneNow(zone)).delegation?.state, 'none');
    const logged: unknown[] = [];
    const look = () =>
        delegationsPass({ pool: db.pool, hosting, lookupDelegation: async (domain) => (delegationDown ? err('timed out') : ok(delegations.get(domain) ?? [])), lookupDs, log: (entry) => logged.push(entry) });
    const token = (await db.pool.query<{ token: string }>('select token from dns_zones where id = $1', [zone.id])).rows[0]?.token;
    for (const [names, state] of [
        [['ns.elsewhere.test'], 'elsewhere'],
        [[OURS[0], 'ns.elsewhere.test'], 'partly'],
        [[`${token}.${OURS[0]}`, OURS[1]], 'active'],
    ] as const) {
        delegations.set('example.com', names.map(String));
        await look();
        assert.equal((await zoneNow(zone)).delegation?.state, state);
    }
    // One that is active is asked again only after ten minutes.
    delegations.set('example.com', []);
    await look();
    assert.equal((await zoneNow(zone)).delegation?.state, 'active');
    await db.pool.query(`update dns_zones set delegation_checked_at = now() - interval '11 minutes'`);
    delegationDown = true;
    await look();
    assert.deepEqual([(await zoneNow(zone)).delegation?.state, logged.length], ['active', 1]);
    delegationDown = false;
    await look();
    assert.equal((await zoneNow(zone)).delegation?.state, 'none');
});

type Custom = CustomDomain & { error?: string };
const domains = (project: string) => `/v1/projects/${project}/domains`;
const addDomain = async (project: string, hostname: string): Promise<Custom> => {
    const added = await call<Custom>('POST', domains(project), userOf(project), { hostname });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    return added.body;
};
const domainNow = async (domain: Custom): Promise<Custom> =>
    (await call<Custom[]>('GET', domains(domain.projectId), userOf(domain.projectId))).body.find(({ id }) => id === domain.id) as Custom;
const point = (domain: Custom) => call<Custom>('POST', `${domains(domain.projectId)}/${domain.id}/point`, userOf(domain.projectId));
/** What the operator does: every record it is given is served. */
const serve = async () => {
    for (const row of await listDnsZoneRows(db.pool, hosting)) {
        if (row.kind === 'publish') {
            await reportDnsZone(db.pool, hosting, row.id, { state: 'published', reason: null, records: row.records.map(({ id, version }) => ({ id, version, state: 'applied', reason: null })) });
        }
    }
};
const delegate = async (domain: string, nameservers = OURS) => {
    delegations.set(domain, nameservers);
    await db.pool.query('update dns_zones set delegation_checked_at = null');
    await delegationsPass({ pool: db.pool, hosting, lookupDelegation: async (name) => ok(delegations.get(name) ?? []), lookupDs, log: () => undefined });
};
const PLATFORM = `PLATFORM ${INGRESS}`;

test('a platform record: at the domain itself beside MX and TXT, below it alone, with a TTL of its own', async () => {
    const zone = await create(shop, 'example.com');
    assert.equal((await add(zone, '@', 'MX', '10 mail.example.org')).status, 201);
    const made = await call<DnsRecord>('POST', `${zones(shop)}/${zone.id}/records`, 'alice', { name: '@', type: 'PLATFORM', ttl: 3600 });
    assert.deepEqual([made.status, made.body.type, made.body.value, made.body.ttl], [201, 'PLATFORM', INGRESS, 60]);
    assert.equal((await add(zone, '@', 'TXT', 'v=spf1 -all')).status, 201);
    assert.equal((await add(zone, '@', 'A', '203.0.113.7')).status, 409);
    // A CNAME to the ingress name is one too.
    assert.equal((await add(zone, 'www', 'CNAME', `${INGRESS.toUpperCase()}.`)).body.type, 'PLATFORM');
    assert.equal((await add(zone, 'www', 'TXT', 'x')).status, 409);
    assert.equal((await add(zone, 'x', 'PLATFORM', 'other.example.org')).status, 400);
    assert.equal((await call('POST', `${zones(shop)}/${zone.id}/records`, 'alice', { name: 'x', type: 'A' })).status, 400);
    // Into an address and back, by what the API answers.
    const at = `${zones(shop)}/${zone.id}/records/${made.body.id}`;
    assert.equal((await call('PUT', at, 'alice', { name: '@', type: 'A', value: '203.0.113.7' })).status, 200);
    assert.deepEqual((await call<DnsRecord>('PUT', at, 'alice', { name: '@', type: 'PLATFORM', value: INGRESS, ttl: 60 })).body.type, 'PLATFORM');
    // A zone file has it as a CNAME, which an import turns back.
    const { zoneFile } = (await call<{ zoneFile: string }>('GET', `${zones(shop)}/${zone.id}/zone-file`)).body;
    assert.match(zoneFile, /^example\.com\.\t60\tIN\tCNAME\tingress\.apps\.openupstream\.test\.$/m);
    const copy = await create(blog, 'example.com');
    assert.equal((await call('POST', `${zones(blog)}/${copy.id}/import`, 'alice', { zoneFile })).status, 200);
    assert.deepEqual(await recordsOf(copy), await recordsOf(zone));
});

test('a Domain in a zone of its Project gets its platform record, and is verified once that is served and the zone in use', async () => {
    const zone = await verified(shop, 'example.com');
    const www = await addDomain(shop, 'www.example.com');
    const apex = await addDomain(shop, 'example.com');
    assert.deepEqual(www.dns, { zoneId: zone.id, zone: 'example.com', delegated: false, pointsHere: true, replaced: [], wildcard: [], blockedBy: [], certificateBlockedBy: [] });
    assert.equal(www.verification.state, 'pending');
    assert.deepEqual(await recordsOf(zone), [`@ ${PLATFORM}`, `www ${PLATFORM}`]);
    // Served, but the domain is still elsewhere: whoever holds it now decides.
    await serve();
    assert.equal((await domainNow(www)).verification.state, 'pending');
    await delegate('example.com', [...OURS, 'ns1.old.example']);
    assert.equal((await domainNow(www)).verification.state, 'pending');
    await delegate('example.com');
    assert.deepEqual([(await domainNow(www)).verification.state, (await domainNow(apex)).verification.state], ['verified', 'verified']);
    // In use already: with the operator's next report, not before.
    const shopDomain = await addDomain(shop, 'shop.example.com');
    const early = await call<Custom>('POST', `${domains(shop)}/${shopDomain.id}/verify`);
    assert.equal(early.status, 409);
    assert.match(early.body.error ?? '', /do not have the platform record/);
    await serve();
    assert.equal((await domainNow(shopDomain)).verification.state, 'verified');
    // Served before there is a Domain: verified as it is added.
    assert.equal((await add(zone, 'app', 'PLATFORM', INGRESS)).status, 201);
    await serve();
    assert.equal((await addDomain(shop, 'app.example.com')).verification.state, 'verified');
});

test('other Projects, other names and pending zones do nothing for a Domain', async () => {
    await verified(shop, 'example.com');
    await create(blog, 'example.net');
    await delegate('example.com');
    for (const [project, hostname] of [[blog, 'www.example.com'], [shop, 'myexample.com'], [blog, 'www.example.net']] as const) {
        const domain = await addDomain(project, hostname);
        await serve();
        assert.deepEqual([(await domainNow(domain)).dns, (await domainNow(domain)).verification.state], [undefined, 'pending'], hostname);
        assert.equal((await point(domain)).status, 409, hostname);
    }
});

test('a Domain at a name with records leaves them; pointing it here replaces its addresses and nothing else', async () => {
    const zone = await verified(shop, 'example.com');
    await delegate('example.com');
    for (const [name, type, value] of [['@', 'A', '203.0.113.7'], ['@', 'AAAA', '2001:db8::7'], ['@', 'MX', '10 mail.example.org'], ['www', 'CNAME', 'old.example.org']] as const) {
        assert.equal((await add(zone, name, type, value)).status, 201);
    }
    const before = await recordsOf(zone);
    const apex = await addDomain(shop, 'example.com');
    const www = await addDomain(shop, 'www.example.com');
    assert.deepEqual(await recordsOf(zone), before);
    assert.deepEqual([apex.dns?.pointsHere, apex.dns?.replaced.map(({ type }) => type), apex.dns?.blockedBy], [false, ['A', 'AAAA'], []]);
    await serve();
    const refused = await call<Custom>('POST', `${domains(shop)}/${www.id}/verify`);
    assert.match(refused.body.error ?? '', /point it here first/);
    assert.equal((await call('POST', `${domains(shop)}/${apex.id}/point`, 'bob')).status, 404);
    const pointed = await point(apex);
    assert.deepEqual([pointed.status, pointed.body.dns?.pointsHere, pointed.body.verification.state], [200, true, 'pending']);
    assert.equal((await point(apex)).status, 200);
    await point(www);
    assert.deepEqual(await recordsOf(zone), ['@ MX 10 mail.example.org', `@ ${PLATFORM}`, `www ${PLATFORM}`]);
    await serve();
    assert.equal((await domainNow(apex)).verification.state, 'verified');
});

test('a name that a wildcard answers for leads here only once it is pointed here', async () => {
    const early = await addDomain(shop, 'early.example.com');
    const zone = await create(shop, 'example.com');
    await add(zone, '*', 'A', '203.0.113.7');
    publishTxt(zone);
    assert.equal((await verify(zone)).status, 200);
    const late = await addDomain(shop, 'late.example.com');
    assert.deepEqual(await recordsOf(zone), ['* A 203.0.113.7']);
    for (const domain of [await domainNow(early), late]) {
        assert.deepEqual([domain.dns?.pointsHere, domain.dns?.replaced, domain.dns?.wildcard.map(({ name }) => name)], [false, [], ['*']]);
    }
    const pointed = await point(late);
    assert.deepEqual([pointed.body.dns?.pointsHere, pointed.body.dns?.wildcard], [true, []]);
    assert.deepEqual(await recordsOf(zone), ['* A 203.0.113.7', `late ${PLATFORM}`]);
});

test('records that a platform record cannot stand beside are never deleted for it', async () => {
    const zone = await verified(shop, 'example.com');
    await add(zone, 'www', 'A', '203.0.113.7');
    await add(zone, 'www', 'TXT', 'keep me');
    await add(zone, 'dev', 'NS', 'ns1.example.org');
    const www = await addDomain(shop, 'www.example.com');
    const below = await addDomain(shop, 'x.dev.example.com');
    const before = await recordsOf(zone);
    assert.deepEqual([www, below].map((domain) => domain.dns?.blockedBy.map(({ name, type }) => `${type} ${name}`)), [['TXT www'], ['NS dev']]);
    for (const [domain, named] of [[www, /TXT at www/], [below, /NS at dev/]] as const) {
        const refused = await point(domain);
        assert.equal(refused.status, 409);
        assert.match(refused.body.error ?? '', named);
    }
    assert.deepEqual(await recordsOf(zone), before);
});

test("a Domain shows the zone's CAA records that keep Let's Encrypt from issuing its certificate", async () => {
    const zone = await verified(shop, 'example.com');
    await add(zone, '@', 'CAA', '0 issue "digicert.com"');
    const www = await addDomain(shop, 'www.example.com');
    const blockers = async () => (await domainNow(www)).dns?.certificateBlockedBy.map(({ name, type, value }) => `${name} ${type} ${value}`);
    assert.deepEqual(www.dns?.certificateBlockedBy.length, 1);
    assert.deepEqual(await blockers(), ['@ CAA 0 issue "digicert.com"']);
    await add(zone, '@', 'CAA', '0 issue "letsencrypt.org"');
    assert.deepEqual(await blockers(), []);
});

test('a name handed to other nameservers verifies no Domain, though the zone has its platform record', async () => {
    const zone = await verified(shop, 'example.com');
    await delegate('example.com');
    const domain = await addDomain(shop, 'x.dev.example.com');
    await add(zone, 'dev', 'NS', 'ns1.example.org');
    await serve();
    const now = await domainNow(domain);
    assert.deepEqual([now.verification.state, now.dns?.pointsHere], ['pending', false]);
});

test('Domains the Project had before get their platform records when the zone is verified', async () => {
    const www = await addDomain(shop, 'www.example.com');
    await addDomain(shop, 'old.example.com');
    const zone = await create(shop, 'example.com');
    await add(zone, 'old', 'A', '203.0.113.7');
    publishTxt(zone);
    const answer = await verify(zone);
    assert.deepEqual([answer.status, answer.body.recordCount], [200, 2]);
    assert.deepEqual(await recordsOf(zone), ['old A 203.0.113.7', `www ${PLATFORM}`]);
    assert.equal((await domainNow(www)).dns?.pointsHere, true);
});

test('a full zone takes no platform record, and says so when asked', async () => {
    const zone = await verified(shop, 'example.com');
    for (const host of [1, 2, 3, 4, 5]) {
        await add(zone, `h${host}`, 'A', '203.0.113.7');
    }
    const free = await addDomain(shop, 'www.example.com');
    assert.equal(free.dns?.pointsHere, false);
    assert.match((await point(free)).body.error ?? '', /at most 5 records/);
    // In place of another record there is room.
    assert.equal((await point(await addDomain(shop, 'h1.example.com'))).status, 200);
});

test("a deleted Domain takes its platform record with it, and no other", async () => {
    const zone = await verified(shop, 'example.com');
    const [www] = [await addDomain(shop, 'www.example.com'), await addDomain(shop, 'example.com')];
    await add(zone, 'a.www', 'A', '203.0.113.7');
    assert.equal((await call('DELETE', `${domains(shop)}/${www?.id}`)).status, 204);
    assert.deepEqual(await recordsOf(zone), [`@ ${PLATFORM}`, 'a.www A 203.0.113.7']);
});

test("a deleted claim leaves the platform record of a name that another Project serves", async () => {
    const zone = await verified(shop, 'example.com');
    const claim = await addDomain(shop, 'www.example.com');
    const served = await addDomain(blog, 'www.example.com');
    assert.ok(served.verification.state === 'pending');
    txt.set(served.verification.txtRecord.name, [served.verification.txtRecord.value]);
    assert.equal((await call('POST', `${domains(blog)}/${served.id}/verify`)).status, 200);
    assert.equal((await call('DELETE', `${domains(shop)}/${claim.id}`)).status, 204);
    assert.deepEqual(await recordsOf(zone), [`www ${PLATFORM}`]);
});

test('a subdomain zone moves up with its platform record, unless others stand beside it', async () => {
    const child = await verified(shop, 'app.example.com');
    await addDomain(shop, 'app.example.com');
    await add(child, '@', 'TXT', 'x');
    const zone = await create(shop, 'example.com');
    publishTxt(zone);
    const refused = await verify(zone);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error ?? '', /app\.example\.com.*TXT/);
    const beside = (await call<DnsRecord[]>('GET', `${zones(shop)}/${child.id}/records`)).body.find(({ type }) => type === 'TXT');
    await call('DELETE', `${zones(shop)}/${child.id}/records/${beside?.id}`);
    assert.equal((await verify(zone)).status, 200);
    assert.deepEqual(await recordsOf(zone), [`app ${PLATFORM}`]);
});

/** A real key, and the DS record that a registry has for a domain signed with it. */
const KEY = '257 3 13 UmQJqFJiY2s074KAAcVKB3pVQ7LOWcMUj9BcWO8N9sxFLxY9qPB4IkipGyyzAXJULSiS21DF0Te71r6B8QpdLw==';
const dsFor = (domain: string) => {
    const ds = dsRecordOf(domain, KEY);
    assert.ok(ds);
    return `${ds.keyTag} ${ds.algorithm} ${ds.digestType} ${ds.digest}`;
};
const dnssec = (method: 'POST' | 'DELETE', zone: DnsZone) => call<DnsZone & { error?: string; until?: string | null }>(method, `${zones(zone.projectId)}/${zone.id}/dnssec`, userOf(zone.projectId));
const reportKey = (zone: DnsZone, dnskey: string | null) => reportDnsZone(db.pool, hosting, zone.id, { state: 'published', reason: null, records: [], dnskey });
const wantedSigning = async (domain: string) => {
    const row = (await listDnsZoneRows(db.pool, hosting)).find((candidate) => candidate.domain === domain);
    return row?.kind === 'publish' ? [row.signing, row.dnskey] : undefined;
};
const waitOver = () => db.pool.query(`update dns_zones set ds_cached_until = ds_cached_until - interval '1 day'`);
/** Signed, with its DS record above. */
const signed = async (project: string, domain: string) => {
    const zone = await verified(project, domain);
    await delegate(domain);
    assert.equal((await dnssec('POST', zone)).status, 200);
    await reportKey(zone, KEY);
    dsAbove.set(domain, [dsFor(domain)]);
    await delegate(domain);
    return zone;
};

test('a zone is signed once its domain is delegated to us, and shows what to enter at the registrar', async () => {
    const zone = await create(shop, 'example.com');
    assert.equal(zone.dnssec, null);
    assert.equal((await dnssec('POST', zone)).status, 409);
    publishTxt(zone);
    await verify(zone);
    await delegate('example.com', [...OURS, 'ns1.old.example']);
    assert.match((await dnssec('POST', zone)).body.error ?? '', /not delegated to/);
    await delegate('example.com');
    assert.deepEqual([(await zoneNow(zone)).dnssec?.signing, (await zoneNow(zone)).dnssec?.parent?.state, await wantedSigning('example.com')], ['off', 'none', [null, null]]);
    const started = await dnssec('POST', zone);
    assert.deepEqual([started.status, started.body.dnssec?.signing, started.body.dnssec?.dsRecord], [200, 'starting', null]);
    assert.deepEqual(await wantedSigning('example.com'), ['on', null]);
    await reportKey(zone, KEY);
    const now = (await zoneNow(zone)).dnssec;
    assert.deepEqual([now?.signing, now?.dsRecord && `${now.dsRecord.keyTag} 13 2 ${now.dsRecord.digest}`], ['on', dsFor('example.com')]);
    // Two days after the delegation: resolvers may ask the old nameservers until then.
    const inHours = (Date.parse(now?.dsRecord?.enterFrom ?? '') - Date.now()) / 3_600_000;
    assert.ok(inHours > 47.9 && inHours <= 48, String(inHours));
    dsAbove.set('example.com', [dsFor('example.com')]);
    await delegate('example.com');
    assert.equal((await zoneNow(zone)).dnssec?.parent?.state, 'ours');
    // Delegated elsewhere, our key signs nothing that is asked.
    await delegate('example.com', ['ns1.new.example']);
    assert.equal((await zoneNow(zone)).dnssec?.dsRecord?.enterFrom, null);
    assert.equal((await call('POST', `${zones(other)}/${zone.id}/dnssec`, 'bob')).status, 404);
});

test("a DS record above that is not the zone's own is shown, signed or not", async () => {
    dsAbove.set('example.com', ['1 8 2 AB']);
    const zone = await verified(shop, 'example.com');
    await delegate('example.com', ['ns1.old.example']);
    assert.deepEqual([(await zoneNow(zone)).dnssec?.parent?.state, (await zoneNow(zone)).dnssec?.parent?.records], ['other', ['1 8 2 AB']]);
});

test('signing stops only when the DS record is gone and caches have dropped it', async () => {
    const zone = await signed(shop, 'example.com');
    const refused = await dnssec('DELETE', zone);
    assert.deepEqual([refused.status, refused.body.until], [409, null]);
    assert.match(refused.body.error ?? '', /still at its registrar/);
    dsDown = true;
    assert.equal((await dnssec('DELETE', zone)).status, 503);
    dsDown = false;
    dsAbove.delete('example.com');
    const early = await dnssec('DELETE', zone);
    const inHours = (Date.parse(early.body.until ?? '') - Date.now()) / 3_600_000;
    assert.ok(early.status === 409 && inHours > 23.9 && inHours <= 24, String(inHours));
    // Asked again, the wait does not start over.
    const again = await dnssec('DELETE', zone);
    assert.deepEqual([again.body.until, (await zoneNow(zone)).dnssec?.cachedUntil], [early.body.until, early.body.until]);
    assert.deepEqual(await wantedSigning('example.com'), ['on', KEY]);
    await waitOver();
    const stopped = await dnssec('DELETE', zone);
    assert.deepEqual([stopped.status, stopped.body.dnssec?.signing, await wantedSigning('example.com')], [200, 'stopping', ['off', KEY]]);
    await reportKey(zone, null);
    assert.deepEqual([(await zoneNow(zone)).dnssec?.signing, await wantedSigning('example.com')], ['off', [null, null]]);
    assert.equal((await dnssec('DELETE', zone)).status, 200);
});

test('switched on again before it was off, it waits for the key it has then', async () => {
    const zone = await verified(shop, 'example.com');
    await delegate('example.com');
    await dnssec('POST', zone);
    await reportKey(zone, KEY);
    await dnssec('DELETE', zone);
    await dnssec('POST', zone);
    assert.deepEqual(await wantedSigning('example.com'), ['on', null]);
    // The operator had stopped it meanwhile.
    await reportKey(zone, null);
    assert.deepEqual([(await zoneNow(zone)).dnssec?.signing, await wantedSigning('example.com')], ['starting', ['on', null]]);
});

test('a key that nobody asked for here is kept: the domain may have its DS record', async () => {
    const old = await signed(shop, 'example.com');
    const next = await create(other, 'example.com');
    assert.ok(next.verification.state === 'pending');
    delegations.set('example.com', next.verification.nameservers);
    assert.equal((await verify(next)).status, 200);
    assert.equal((await zoneNow(old)).dnssec, null);
    assert.deepEqual(await wantedSigning('example.com'), [null, null]);
    await reportKey(next, KEY);
    await delegate('example.com', next.verification.nameservers);
    assert.deepEqual([(await zoneNow(next)).dnssec?.signing, (await zoneNow(next)).dnssec?.parent?.state], ['on', 'ours']);
});

test('a signed subdomain moves into its domain once no resolver has its DS record', async () => {
    const child = await signed(shop, 'app.example.com');
    const zone = await create(shop, 'example.com');
    publishTxt(zone);
    const refused = await verify(zone);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error ?? '', /app\.example\.com is signed: its DS record is still/);
    dsDown = true;
    assert.equal((await verify(zone)).status, 503);
    dsDown = false;
    dsAbove.delete('app.example.com');
    assert.match((await verify(zone)).body.error ?? '', /may keep it until/);
    assert.equal((await zoneNow(child)).verification.state, 'verified');
    await waitOver();
    assert.deepEqual((await verify(zone)).body.merged, ['app.example.com']);
});

test('a domain delegated here already does not wait for its signed subdomain: nothing answers for it until then', async () => {
    await signed(shop, 'app.example.com');
    const zone = await create(shop, 'example.com');
    assert.ok(zone.verification.state === 'pending');
    delegations.set('example.com', zone.verification.nameservers);
    assert.deepEqual((await verify(zone)).body.merged, ['app.example.com']);
});

test('signing does not stop while the key is unknown and the domain has a DS record', async () => {
    const zone = await verified(shop, 'example.com');
    await delegate('example.com');
    dsAbove.set('example.com', [dsFor('example.com')]);
    await dnssec('POST', zone);
    // Signed at the provider before, which the operator has not told yet.
    assert.equal((await dnssec('DELETE', zone)).status, 409);
    assert.deepEqual(await wantedSigning('example.com'), ['on', null]);
    dsAbove.clear();
    assert.equal((await dnssec('DELETE', zone)).status, 200);
});

test('a subdomain whose key is unknown and that has a DS record does not move', async () => {
    const child = await verified(shop, 'app.example.com');
    dsAbove.set('app.example.com', [dsFor('app.example.com')]);
    const zone = await create(shop, 'example.com');
    publishTxt(zone);
    assert.equal((await verify(zone)).status, 409);
    assert.equal((await zoneNow(child)).verification.state, 'verified');
});

test('a signed zone is looked at on every pass until its DS record was seen', async () => {
    const looks: string[] = [];
    const pass = () =>
        delegationsPass({ pool: db.pool, hosting, lookupDelegation: async (domain) => ok(delegations.get(domain) ?? []), lookupDs: (domain) => (looks.push(domain), lookupDs(domain)), log: () => undefined });
    const zone = await verified(shop, 'example.com');
    await delegate('example.com');
    await pass();
    assert.deepEqual(looks, []);
    await dnssec('POST', zone);
    await reportKey(zone, KEY);
    await pass();
    dsAbove.set('example.com', [dsFor('example.com')]);
    await pass();
    await pass();
    assert.deepEqual(looks, ['example.com', 'example.com']);
});
