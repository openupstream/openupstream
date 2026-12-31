import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import {
    type AccountUsage,
    type AccountRecord,
    type DatabaseRow,
    type DomainRouting,
    type FunctionRow,
    type JobRow,
    INTERNAL_ACCOUNTS_PATH,
    type DnsZoneRow,
    INTERNAL_DATABASES_PATH,
    INTERNAL_DNS_ZONES_PATH,
    INTERNAL_FUNCTIONS_PATH,
    INTERNAL_JOBS_PATH,
    INTERNAL_MAIL_LEASES_PATH,
    INTERNAL_MAIL_OUTCOMES_PATH,
    INTERNAL_MAIL_RETURNS_PATH,
    type MailLease,
    type MailOutcome,
    internalMailContentPath,
    INTERNAL_ROUTES_PATH,
    INTERNAL_SERVICES_PATH,
    PLATFORM,
    internalApiKeyPath,
    internalUserPath,
    internalInvitedPath,
    isFunctionRows,
    type ServiceRow,
} from '@openupstream/sdk';
import { err, ok } from '../result.js';
import type { Authenticate } from './auth.js';
import { changeCounter } from '../db/changes.js';
import { createInternalServer, rowsTag } from './server.js';

const operator = 'system:serviceaccount:openupstream-system:databases-operator';
const billing = 'system:serviceaccount:project-00000000-0000-4000-8000-000000000002:billing';
const routesOperator = 'system:serviceaccount:openupstream-system:routes-operator';
const routings: DomainRouting[] = [
    {
        projectId: PLATFORM.project.id,
        projectName: PLATFORM.project.name,
        domainId: '0b7c3f1e-2d4a-4c8b-9e6f-111111111111',
        hostname: 'shop-a1b2c3d4.openupstream.app',
        kind: 'default',
        routes: [{ id: '0b7c3f1e-2d4a-4c8b-9e6f-222222222222', pathPrefix: '/', kind: 'bucket', bucketId: '77777777-7777-4777-8777-777777777777', bucketName: 'shop-site', spaFallback: true }],
    },
];
const rows: DatabaseRow[] = [{ project: PLATFORM.project, database: { ...PLATFORM.database, homeSite: 'hetzner-fsn1' } }];
let databaseRowsNow = rows;
const dnsOperator = 'system:serviceaccount:openupstream-system:dns-operator';
const dnsRows: DnsZoneRow[] = [{ kind: 'remove', id: '0b7c3f1e-2d4a-4c8b-9e6f-999999999999', domain: 'old.example' }];
const dnsReports: unknown[][] = [];
const servicesOperator = 'system:serviceaccount:openupstream-system:services-operator';
const serviceRows: ServiceRow[] = [
    {
        project: PLATFORM.project,
        service: {
            id: '0b7c3f1e-2d4a-4c8b-9e6f-333333333333',
            name: 'api',
            image: 'nginx:1.27',
            imageDigest: `sha256:${'a'.repeat(64)}`,
            replicas: 2,
            memoryMb: 256,
            cpuMillicores: 250,
            cpuBurst: 2 as const,
            port: 8080,
        },
        pinnedImage: `docker.io/library/nginx@sha256:${'a'.repeat(64)}`,
        site: 'hetzner-fsn1',
        secrets: ['API_KEY'],
        variables: { MODE: 'test' },
        envVersion: 'd41d8cd98f00b204e9800998ecf8427e',
        databases: [{ id: PLATFORM.database.id, name: PLATFORM.database.name }],
    },
];
const jobsOperator = 'system:serviceaccount:openupstream-system:jobs-operator';
const jobRows: JobRow[] = [
    {
        project: PLATFORM.project,
        job: {
            id: '0b7c3f1e-2d4a-4c8b-9e6f-444444444444',
            name: 'nightly',
            image: 'nginx:1.27',
            imageDigest: `sha256:${'a'.repeat(64)}`,
            command: ['node', 'dist/nightly.js'],
            args: null,
            memoryMb: 256,
            cpuMillicores: 250,
            cpuBurst: 2 as const,
            timeoutSeconds: 3600,
            schedule: '0 3 * * *',
            timeZone: 'Europe/Berlin',
        },
        pinnedImage: `docker.io/library/nginx@sha256:${'a'.repeat(64)}`,
        site: 'hetzner-fsn1',
        databases: [],
        secrets: [],
        variables: {},
    },
];
const functionsOperator = 'system:serviceaccount:openupstream-system:functions-operator';
const functionRows: FunctionRow[] = [
    {
        id: '0b7c3f1e-2d4a-4c8b-9e6f-555555555555',
        projectId: PLATFORM.project.id,
        componentDigest: `sha256:${'b'.repeat(64)}`,
        memoryMb: 64,
        cpuMs: 50,
        timeoutMs: 30000,
        concurrency: 10,
        secrets: ['TOKEN'],
        variables: { MODE: 'test' },
        envVersion: '',
        origins: [
            { name: 'api', kind: 'service', serviceId: '0b7c3f1e-2d4a-4c8b-9e6f-333333333333', port: 8080 },
            { name: 'shop-site', kind: 'bucket', bucketId: '77777777-7777-4777-8777-777777777777', bucketName: 'shop-site' },
        ],
    },
];
const madauthSidecar = 'system:serviceaccount:project-00000000-0000-4000-8000-000000000002:madauth';
const mailSender = 'system:serviceaccount:openupstream-system:mail-sender';
const mailLease: MailLease = {
    deliveryId: '0b7c3f1e-2d4a-4c8b-9e6f-666666666661',
    leaseId: '0b7c3f1e-2d4a-4c8b-9e6f-666666666662',
    messageId: '0b7c3f1e-2d4a-4c8b-9e6f-666666666663',
    recipient: 'ada@example.test',
    envelopeFrom: 'b-x@bounce.mail.test',
    sizeBytes: 4,
    attempt: 1,
};
const mailReported: MailOutcome[] = [];
/** What the madAuth calls did, in order. */
const madauthCalls: string[] = [];
const accountId = '0b7c3f1e-2d4a-4c8b-9e6f-1a2b3c4d5e6f';
const unknownId = '0b7c3f1e-2d4a-4c8b-9e6f-000000000000';

/** Tokens are the username they authenticate as; `broken` makes the review fail. */
const authenticate: Authenticate = async (token) =>
    token === 'broken'
        ? err({ kind: 'review-failed', message: 'connection refused' })
        : token.startsWith('system:')
          ? ok({ username: token })
          : err({ kind: 'unauthenticated', reason: 'invalid' });

let listFails = false;
let rowsFail = false;
/** The Services' rows as the fake store has them now, and its changes. */
let serviceRowsNow: ServiceRow[] = [];
const changes = changeCounter();
/** The one Account's Holds, as the fake store keeps them. */
const holds = new Set<string>();
let server: Server;
let base: string;

const record = (): AccountRecord => ({
    id: accountId,
    name: 'Erin AG',
    createdAt: '2026-10-20T00:00:00.000Z',
    holds: [...holds].sort(),
    members: [{ authSubject: 'erin', email: 'erin@example.test', role: 'owner' }],
});

before(async () => {
    server = createInternalServer({
        authenticate,
        allowedCallers: new Set([operator]),
        billingCallers: new Set([billing]),
        routesCallers: new Set([routesOperator]),
        servicesCallers: new Set([servicesOperator]),
        jobsCallers: new Set([jobsOperator]),
        functionsCallers: new Set([functionsOperator]),
        dnsCallers: new Set([dnsOperator]),
        listDnsZoneRows: async () => dnsRows,
        reportDnsZone: async (id, report) => void dnsReports.push([id, report]),
        dnsZoneRemoved: async (id) => void dnsReports.push([id]),
        madauthCallers: new Set([madauthSidecar]),
        mailCallers: new Set([mailSender]),
        mail: {
            lease: async (asking) => [{ ...mailLease, attempt: asking.limit }],
            content: async (id) => (id === mailLease.messageId ? ok(Buffer.from([0x46, 0xff, 0x0d, 0x0a])) : id === unknownId ? ok(undefined) : err('sealed with another key')),
            record: async (outcomes) => void mailReported.push(...outcomes),
            returned: async (returned) => returned.kind === 'bounce',
        },
        removeUser: async (subject) => void madauthCalls.push(`user ${subject}`),
        revokeApiKey: async (subject, keyId) => void madauthCalls.push(`key ${subject} ${keyId}`),
        isInvited: async (hash) => hash === 'a'.repeat(64),
        listDomainRoutings: async () => routings,
        listServiceRows: async () => (rowsFail ? err('cannot read the default Site') : ok(serviceRowsNow)),
        listJobRows: async () => (rowsFail ? err('cannot read the default Site') : ok(jobRows)),
        listFunctionRows: async () => functionRows,
        listDatabaseRows: async () => {
            if (listFails) {
                throw new Error('database down');
            }
            return databaseRowsNow;
        },
        getAccount: async (id) => (id === accountId ? record() : undefined),
        accountUsage: async (id, month) =>
            /^\d{4}-\d{2}$/.test(month)
                ? {
                      accountId: id,
                      month,
                      hours: 720,
                      meteredHours: 700,
                      usage: [{ projectId: PLATFORM.project.id, resource: { kind: 'database', id: PLATFORM.database.id }, unit: 'storage_gb_hours', quantity: 3500 }],
                  }
                : undefined,
        placeHold: async (id, reason) => id === accountId && (holds.add(reason), true),
        liftHold: async (id, reason) => id === accountId && (holds.delete(reason), true),
        changes,
        waitTimeoutMs: 300,
    });
    serviceRowsNow = serviceRows;
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
    server.close();
});

const get = (token?: string, path = INTERNAL_DATABASES_PATH, method = 'GET') =>
    fetch(`${base}${path}`, { method, headers: token === undefined ? {} : { authorization: `Bearer ${token}` } });

test('the databases operator gets every Database with its Project', async () => {
    const response = await get(operator);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), rows);
});

test('the Functions operator gets every Function with its origins, in the shape it checks; others get 403', async () => {
    const response = await get(functionsOperator, INTERNAL_FUNCTIONS_PATH);
    assert.equal(response.status, 200);
    const body: unknown = await response.json();
    assert.deepEqual(body, functionRows);
    assert.ok(isFunctionRows(body));
    const tag = response.headers.get('etag')?.replaceAll('"', '');
    assert.equal(tag, rowsTag(functionRows));
    // Unchanged rows: the long-poll answers 304 once it has waited.
    assert.equal((await get(functionsOperator, `${INTERNAL_FUNCTIONS_PATH}?wait=${tag}`)).status, 304);
    for (const caller of [operator, routesOperator, servicesOperator, jobsOperator]) {
        assert.equal((await get(caller, INTERNAL_FUNCTIONS_PATH)).status, 403, caller);
    }
    assert.equal((await get(functionsOperator, INTERNAL_SERVICES_PATH)).status, 403);
    assert.ok(!isFunctionRows([{ ...functionRows[0], origins: [{ name: 'x', kind: 'bucket' }] }]));
    assert.ok(!isFunctionRows({}));
});

test('without a token: 401', async () => {
    assert.equal((await get()).status, 401);
});

test('a token the API server rejects: 401', async () => {
    assert.equal((await get('forged')).status, 401);
});

test('any other ServiceAccount: 403', async () => {
    assert.equal((await get('system:serviceaccount:project-x:default')).status, 403);
});

test('when the token cannot be checked: 503, so the operator retries', async () => {
    assert.equal((await get('broken')).status, 503);
});

test('unknown paths and methods', async () => {
    assert.equal((await get(operator, '/internal/v1/other')).status, 404);
    const post = await get(operator, INTERNAL_DATABASES_PATH, 'POST');
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET');
});

test('a failing database answers 500 without details', async () => {
    listFails = true;
    const response = await get(operator);
    listFails = false;
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: 'internal error' });
});

test('the billing service reads an Account with its Holds and Members', async () => {
    const response = await get(billing, `${INTERNAL_ACCOUNTS_PATH}/${accountId}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), record());
    assert.equal((await get(billing, `${INTERNAL_ACCOUNTS_PATH}/${unknownId}`)).status, 404);
    assert.equal((await get(billing, `${INTERNAL_ACCOUNTS_PATH}/not-a-uuid`)).status, 404);
});

test("the billing service reads an Account's usage of a month; nobody else does", async () => {
    const response = await get(billing, `${INTERNAL_ACCOUNTS_PATH}/${accountId}/usage?month=2026-11`);
    assert.equal(response.status, 200);
    const usage = (await response.json()) as AccountUsage;
    assert.deepEqual([usage.month, usage.hours, usage.meteredHours, usage.usage.length], ['2026-11', 720, 700, 1]);
    assert.equal((await get(billing, `${INTERNAL_ACCOUNTS_PATH}/${accountId}/usage?month=November`)).status, 400);
    assert.equal((await get(billing, `${INTERNAL_ACCOUNTS_PATH}/${accountId}/usage`)).status, 400);
    assert.equal((await get(billing, `${INTERNAL_ACCOUNTS_PATH}/${unknownId}/usage?month=2026-11`)).status, 404);
    assert.equal((await get(operator, `${INTERNAL_ACCOUNTS_PATH}/${accountId}/usage?month=2026-11`)).status, 403);
});

test('the billing service places and lifts Holds; both are idempotent', async () => {
    const hold = `${INTERNAL_ACCOUNTS_PATH}/${accountId}/holds/payment-method`;
    for (const _ of [1, 2]) {
        const placed = await get(billing, hold, 'PUT');
        assert.equal(placed.status, 204);
        assert.equal(await placed.text(), '');
    }
    assert.deepEqual([...holds], ['payment-method']);
    assert.equal((await get(billing, hold, 'DELETE')).status, 204);
    assert.equal((await get(billing, hold, 'DELETE')).status, 204);
    assert.deepEqual([...holds], []);
    assert.equal((await get(billing, `${INTERNAL_ACCOUNTS_PATH}/${unknownId}/holds/payment-method`, 'PUT')).status, 404);
    assert.equal((await get(billing, `${INTERNAL_ACCOUNTS_PATH}/${accountId}/holds/Not_A_Label`, 'PUT')).status, 404);
    const post = await get(billing, hold, 'POST');
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'PUT, DELETE');
});

test('the Routes operator gets the routing table', async () => {
    const response = await get(routesOperator, INTERNAL_ROUTES_PATH);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), routings);
});

test('each caller only gets its own routes', async () => {
    assert.equal((await get(operator, INTERNAL_ROUTES_PATH)).status, 403);
    assert.equal((await get(routesOperator)).status, 403);
    assert.equal((await get(operator, `${INTERNAL_ACCOUNTS_PATH}/${accountId}`)).status, 403);
    assert.equal((await get(operator, `${INTERNAL_ACCOUNTS_PATH}/${accountId}/holds/unpaid`, 'DELETE')).status, 403);
    assert.equal((await get(billing)).status, 403);
    assert.deepEqual([...holds], []);
});

test('the Services operator gets every Service; nobody else does', async () => {
    const response = await get(servicesOperator, INTERNAL_SERVICES_PATH);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), serviceRows);
    assert.equal((await get(operator, INTERNAL_SERVICES_PATH)).status, 403);
    assert.equal((await get(servicesOperator)).status, 403);
});

test('the Jobs operator gets every Job; nobody else does', async () => {
    const response = await get(jobsOperator, INTERNAL_JOBS_PATH);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), jobRows);
    assert.equal((await get(servicesOperator, INTERNAL_JOBS_PATH)).status, 403);
    assert.equal((await get(jobsOperator, INTERNAL_SERVICES_PATH)).status, 403);
});

test('without the default Site the Services and Jobs operators get 503, and try again on their next pass', async () => {
    rowsFail = true;
    try {
        assert.equal((await get(servicesOperator, INTERNAL_SERVICES_PATH)).status, 503);
        assert.equal((await get(jobsOperator, INTERNAL_JOBS_PATH)).status, 503);
    } finally {
        rowsFail = false;
    }
});

test("madAuth's sidecar removes deleted users and revokes API keys; nobody else does", async () => {
    madauthCalls.length = 0;
    assert.equal((await get(madauthSidecar, internalUserPath('usr_Ab-9'), 'DELETE')).status, 204);
    assert.equal((await get(madauthSidecar, internalApiKeyPath('usr_Ab-9', 'key_1'), 'DELETE')).status, 204);
    assert.deepEqual(madauthCalls, ['user usr_Ab-9', 'key usr_Ab-9 key_1']);
    assert.equal((await get(billing, internalUserPath('usr_Ab-9'), 'DELETE')).status, 403);
    assert.equal((await get(operator, internalApiKeyPath('usr_Ab-9', 'key_1'), 'DELETE')).status, 403);
    assert.equal((await get(madauthSidecar, internalUserPath('usr_Ab-9'))).status, 405);
    assert.equal((await get(madauthSidecar, internalUserPath('usr.x'), 'DELETE')).status, 404);
    assert.equal((await get(madauthSidecar, INTERNAL_ACCOUNTS_PATH + '/' + accountId)).status, 403);
    assert.equal(madauthCalls.length, 2);
});

test("madAuth's sidecar asks whether an address is invited, by its hash; nobody else does (decision 142)", async () => {
    const invited = await get(madauthSidecar, internalInvitedPath('a'.repeat(64)));
    assert.equal(invited.status, 200);
    assert.deepEqual(await invited.json(), { invited: true });
    assert.deepEqual(await (await get(madauthSidecar, internalInvitedPath('b'.repeat(64)))).json(), { invited: false });
    assert.equal((await get(billing, internalInvitedPath('a'.repeat(64)))).status, 403);
    assert.equal((await get(madauthSidecar, internalInvitedPath('dora@example.com'))).status, 404, 'never an address');
    assert.equal((await get(madauthSidecar, internalInvitedPath('a'.repeat(64)), 'DELETE')).status, 405);
});

test('a long-poll answers when the rows differ from what the operator has, or 304 after its time (decision 178)', async () => {
    const get = (query = '') => fetch(`${base}${INTERNAL_SERVICES_PATH}${query}`, { headers: { authorization: `Bearer ${servicesOperator}` } });
    const plain = await get();
    const tag = rowsTag(serviceRows);
    assert.equal(plain.headers.get('etag'), `"${tag}"`);
    // Another tag: the rows differ from it, so at once.
    const other = await get('?wait=0123');
    assert.equal(other.status, 200);
    assert.deepEqual(await other.json(), serviceRows);

    // The same rows: it waits, a change heard that leaves the rows as they are wakes nothing, then 304.
    const started = Date.now();
    const waiting = get(`?wait=${tag}`);
    setTimeout(() => changes.bump(), 50);
    const unchanged = await waiting;
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.headers.get('etag'), `"${tag}"`);
    assert.ok(Date.now() - started >= 250);

    // A change of the rows: answered once it is heard, well before the time is up.
    const changed = [{ ...serviceRows[0], service: { ...serviceRows[0]!.service, replicas: 3 } }] as ServiceRow[];
    const begun = Date.now();
    const next = get(`?wait=${tag}`);
    setTimeout(() => {
        serviceRowsNow = changed;
        changes.bump();
    }, 50);
    const answered = await next;
    assert.equal(answered.status, 200);
    assert.ok(Date.now() - begun < 250);
    assert.deepEqual(await answered.json(), changed);
    assert.equal(answered.headers.get('etag'), `"${rowsTag(changed)}"`);
    serviceRowsNow = serviceRows;
});

test("the Databases operator's long-poll answers once a Service's role is in its rows (decisions 173 and 178)", async () => {
    const get = (query = '') => fetch(`${base}${INTERNAL_DATABASES_PATH}${query}`, { headers: { authorization: `Bearer ${operator}` } });
    const plain = await get();
    const tag = rowsTag(rows);
    assert.equal(plain.headers.get('etag'), `"${tag}"`);
    assert.deepEqual(await plain.json(), rows);

    // A write elsewhere, which leaves these rows as they are, wakes nothing.
    const waiting = get(`?wait=${tag}`);
    setTimeout(() => changes.bump(), 50);
    assert.equal((await waiting).status, 304);

    const withRole = [{ ...rows[0]!, roles: [{ id: '77777777-7777-4777-8777-777777777777', name: 'svc_api', login: true }] }] as DatabaseRow[];
    const begun = Date.now();
    const next = get(`?wait=${tag}`);
    setTimeout(() => {
        databaseRowsNow = withRole;
        changes.bump();
    }, 50);
    const answered = await next;
    assert.equal(answered.status, 200);
    assert.ok(Date.now() - begun < 250);
    assert.deepEqual(await answered.json(), withRole);
    databaseRowsNow = rows;
});

test('the sender leases deliveries, reads a leased Message and reports outcomes; nobody else does', async () => {
    const call = (path: string, body?: unknown, as = mailSender) =>
        fetch(`${base}${path}`, {
            headers: { authorization: `Bearer ${as}` },
            ...(body === undefined ? {} : { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }),
        });
    const leased = await call(INTERNAL_MAIL_LEASES_PATH, { pool: 'main', limit: 7 });
    assert.deepEqual(await leased.json(), [{ ...mailLease, attempt: 7 }]);
    for (const body of ['{', { pool: 'other', limit: 1 }, { pool: 'main', limit: 0 }, { pool: 'main', limit: 101 }]) {
        assert.equal((await call(INTERNAL_MAIL_LEASES_PATH, body)).status, 400);
    }
    const content = await call(internalMailContentPath(mailLease.messageId));
    assert.equal(content.headers.get('content-type'), 'message/rfc822');
    assert.deepEqual(Buffer.from(await content.arrayBuffer()), Buffer.from([0x46, 0xff, 0x0d, 0x0a]));
    assert.equal((await call(internalMailContentPath(unknownId))).status, 404);
    assert.equal((await call(internalMailContentPath(accountId))).status, 500);

    const { deliveryId, leaseId } = mailLease;
    const outcomes: MailOutcome[] = [
        { deliveryId, leaseId, result: 'bounced', response: '550 5.1.1 no such user', code: 550, status: '5.1.1', host: 'mx.example.test', encrypted: true },
        { deliveryId, leaseId, result: 'postponed', seconds: 60, refused: true },
    ];
    assert.equal((await call(INTERNAL_MAIL_OUTCOMES_PATH, { outcomes })).status, 204);
    assert.deepEqual(mailReported, outcomes);
    assert.equal((await call(INTERNAL_MAIL_OUTCOMES_PATH, { outcomes: [{ deliveryId, leaseId, result: 'lost' }] })).status, 400);

    const bounce = await call(INTERNAL_MAIL_RETURNS_PATH, { kind: 'bounce', address: 'b-1.2', status: '5.1.1', response: 'no such user' });
    assert.deepEqual([bounce.status, await bounce.json()], [200, { recorded: true }]);
    const complaint = await call(INTERNAL_MAIL_RETURNS_PATH, { kind: 'complaint', recipients: ['ada@a.example'] });
    assert.deepEqual([complaint.status, await complaint.json()], [200, { recorded: false }]);
    assert.equal((await call(INTERNAL_MAIL_RETURNS_PATH, { kind: 'letter' })).status, 400);
    assert.equal((await call(INTERNAL_MAIL_RETURNS_PATH, { kind: 'complaint', recipients: [] }, operator)).status, 403);

    assert.equal((await call(INTERNAL_MAIL_LEASES_PATH, { pool: 'main', limit: 1 }, operator)).status, 403);
    assert.equal((await call(internalMailContentPath(mailLease.messageId), undefined, operator)).status, 403);
});

test('the DNS operator lists zones and reports on them; others get 403', async () => {
    const listed = await get(dnsOperator, INTERNAL_DNS_ZONES_PATH);
    assert.deepEqual([listed.status, await listed.json()], [200, dnsRows]);
    const send = (caller: string, method: string, path: string, body?: string) =>
        fetch(`${base}${INTERNAL_DNS_ZONES_PATH}/${path}`, { method, headers: { authorization: `Bearer ${caller}` }, ...(body === undefined ? {} : { body }) });
    const report = { state: 'published', reason: null, records: [{ id: accountId, version: 2, state: 'refused', reason: 'no' }] };
    assert.equal((await send(dnsOperator, 'PUT', `${accountId}/state`, JSON.stringify(report))).status, 204);
    assert.equal((await send(dnsOperator, 'DELETE', `removals/${accountId}`)).status, 204);
    assert.deepEqual(dnsReports, [[accountId, report], [accountId]]);
    for (const body of ['', 'x', '{}', JSON.stringify({ ...report, state: 'served' }), JSON.stringify({ ...report, records: [{ id: 'x' }] })]) {
        assert.equal((await send(dnsOperator, 'PUT', `${accountId}/state`, body)).status, 400, body);
    }
    assert.equal((await get(routesOperator, INTERNAL_DNS_ZONES_PATH)).status, 403);
    assert.equal((await send(routesOperator, 'PUT', `${accountId}/state`, JSON.stringify(report))).status, 403);
    assert.equal((await send(routesOperator, 'DELETE', `removals/${accountId}`)).status, 403);
    assert.equal(dnsReports.length, 2);
});
