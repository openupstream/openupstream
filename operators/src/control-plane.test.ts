import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { INTERNAL_DATABASES_PATH, PLATFORM } from '@openupstream/sdk';
import { controlPlaneRows, parseFunctionRows, parseJobRows, parseRoutings, parseRows, parseServiceRows } from './control-plane.js';

const rows = [{ project: PLATFORM.project, database: PLATFORM.database }];

let server: Server;
let base: string;
let reply: { status: number; body: string } = { status: 200, body: JSON.stringify(rows) };
const seen: { path: string | undefined; authorization: string | undefined }[] = [];

before(async () => {
    server = createServer((req, res) => {
        seen.push({ path: req.url, authorization: req.headers.authorization });
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(reply.body);
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
    server.close();
});

test('rows come from the internal API with the current token, read on every call', async () => {
    const tokens = ['first\n', 'rotated\n'];
    const fetchRows = controlPlaneRows(base, async () => tokens.shift() ?? '');
    seen.length = 0;
    reply = { status: 200, body: JSON.stringify(rows) };
    assert.deepEqual(await fetchRows(), { ok: true, value: rows });
    await fetchRows();
    assert.deepEqual(seen, [
        { path: INTERNAL_DATABASES_PATH, authorization: 'Bearer first' },
        { path: INTERNAL_DATABASES_PATH, authorization: 'Bearer rotated' },
    ]);
});

test('a refusal is reported with its status', async () => {
    reply = { status: 403, body: '{"error":"caller not allowed"}' };
    const result = await controlPlaneRows(base, async () => 't')();
    assert.deepEqual(result, { ok: false, error: { kind: 'status', status: 403, body: '{"error":"caller not allowed"}' } });
});

test('a body that is not a list of rows is malformed', async () => {
    reply = { status: 200, body: '{"rows": []}' };
    assert.equal((await controlPlaneRows(base, async () => 't')()).ok, false);
    reply = { status: 200, body: 'not json' };
    const result = await controlPlaneRows(base, async () => 't')();
    assert.equal(!result.ok && result.error.kind, 'malformed');
});

test('an unreachable control plane or unreadable token is reported, not thrown', async () => {
    const down = await controlPlaneRows('http://127.0.0.1:1', async () => 't')();
    assert.equal(!down.ok && down.error.kind, 'unreachable');
    assert.match(!down.ok && down.error.kind === 'unreachable' ? down.error.message : '', /^fetch failed: .+/);
    const noToken = await controlPlaneRows(base, () => Promise.reject(new Error('ENOENT')))();
    assert.deepEqual(noToken, { ok: false, error: { kind: 'unreachable', message: 'ENOENT' } });
});

test('only the shape is checked; rows that cannot run are the manifests’ to judge', () => {
    assert.equal(parseRows([]).ok, true);
    assert.equal(parseRows([{ project: { id: 'p' }, database: { id: 'd', memoryMb: 1 } }]).ok, true);
    assert.equal(parseRows([{ project: { id: 'p' } }]).ok, false);
    assert.equal(parseRows([{ project: null, database: { id: 'd' } }]).ok, false);
    assert.equal(parseRows(null).ok, false);
});

test('the routing table is checked for its shape', () => {
    const routing = {
        projectId: 'p',
        projectName: 'shop',
        domainId: 'd',
        hostname: 'shop-a1b2c3d4.openupstream.app',
        kind: 'default',
        routes: [{ id: 'r', pathPrefix: '/', kind: 'bucket', bucketName: 'shop-site', spaFallback: false }],
    };
    assert.deepEqual(parseRoutings([routing]), { ok: true, value: [routing] });
    // A public Service's own hostname (decision 182).
    assert.deepEqual(parseRoutings([{ ...routing, kind: 'service' }]), { ok: true, value: [{ ...routing, kind: 'service' }] });
    assert.equal(parseRoutings([{ ...routing, kind: 'other' }]).ok, false);
    assert.equal(parseRoutings([{ ...routing, routes: [{ id: 'r' }] }]).ok, false);
    assert.equal(parseRoutings({}).ok, false);
    // Routes to Functions (decision 216), kept apart from the others.
    const functionRoutes = [{ id: 'r2', pathPrefix: '/api', kind: 'function', functionId: 'f' }];
    assert.ok(parseRoutings([{ ...routing, functionRoutes }]).ok);
    assert.equal(parseRoutings([{ ...routing, functionRoutes: [{ ...functionRoutes[0], functionId: 1 }] }]).ok, false);
    assert.equal(parseRoutings([{ ...routing, functionRoutes: {} }]).ok, false);
});

test('Functions from the control plane are checked for their shape', () => {
    const row = {
        id: 'f',
        projectId: 'p',
        componentDigest: `sha256:${'a'.repeat(64)}`,
        memoryMb: 64,
        cpuMs: 50,
        timeoutMs: 30000,
    concurrency: 10,
        secrets: ['TOKEN'],
        variables: { MODE: 'live' },
        envVersion: 'v1',
        origins: [
            { name: 'site', kind: 'bucket', bucketId: 'b', bucketName: 'shop-site' },
            { name: 'api', kind: 'service', serviceId: 's', port: 8080 },
        ],
    };
    assert.deepEqual(parseFunctionRows([row]), { ok: true, value: [row] });
    assert.equal(parseFunctionRows([{ ...row, origins: [{ name: 'api', kind: 'service', serviceId: 's' }] }]).ok, false);
    assert.equal(parseFunctionRows([{ ...row, secrets: [1] }]).ok, false);
    assert.equal(parseFunctionRows([{ ...row, concurrency: '10' }]).ok, false);
    assert.equal(parseFunctionRows({}).ok, false);
});

test('Services from the control plane: only rows with an image pinned by digest, a Site id and a port or none', () => {
    const row = {
        project: { id: 'p', accountId: 'a', name: 'shop', createdAt: '2026-10-31T00:00:00Z' },
        service: { id: 's', name: 'api', image: 'nginx', imageDigest: `sha256:${'a'.repeat(64)}`, replicas: 1, memoryMb: 128, cpuMillicores: 100, cpuBurst: 2, port: 80 },
        pinnedImage: `docker.io/library/nginx@sha256:${'a'.repeat(64)}`,
        site: 'hetzner-fsn1',
        secrets: ['API_KEY'],
        variables: { MODE: 'test' },
        envVersion: 'v',
    };
    assert.ok(parseServiceRows([row]).ok);
    assert.equal(parseServiceRows([{ ...row, pinnedImage: 'docker.io/library/nginx:latest' }]).ok, false);
    assert.equal(parseServiceRows([{ ...row, site: 'home-a' }]).ok, true, 'which Sites exist is the nodes\' (ADR-0007)');
    assert.equal(parseServiceRows([{ ...row, site: 'not a site' }]).ok, false);
    // What it names for its containers is part of every row (decision 170).
    assert.equal(parseServiceRows([{ ...row, secrets: undefined }]).ok, false);
    assert.equal(parseServiceRows([{ ...row, variables: { MODE: 1 } }]).ok, false);
    assert.equal(parseServiceRows([{ ...row, envVersion: undefined }]).ok, false);
    // A worker (decision 98) has no port; it must not make the whole list malformed.
    assert.ok(parseServiceRows([row, { ...row, service: { ...row.service, port: null } }]).ok);
    assert.equal(parseServiceRows([{ ...row, service: { ...row.service, port: '80' } }]).ok, false);
    assert.ok(parseServiceRows([{ ...row, service: { ...row.service, command: ['sh'], args: ['-c'] } }]).ok);
    assert.equal(parseServiceRows([{ ...row, service: { ...row.service, command: 'sh' } }]).ok, false);
});

test('Jobs from the control plane: only rows with an image pinned by digest, a compute Site and lists of strings', () => {
    const row = {
        project: { id: 'p', accountId: 'a', name: 'shop', createdAt: '2026-10-31T00:00:00Z' },
        job: {
            id: 'j',
            name: 'nightly',
            image: 'nginx',
            imageDigest: `sha256:${'a'.repeat(64)}`,
            command: ['sh', '-c', 'date'],
            args: null,
            memoryMb: 128,
            cpuMillicores: 100,
            cpuBurst: 2,
            timeoutSeconds: 60,
            schedule: null,
            timeZone: null,
        },
        pinnedImage: `docker.io/library/nginx@sha256:${'a'.repeat(64)}`,
        site: 'hetzner-fsn1',
        secrets: [],
        variables: {},
    };
    assert.ok(parseJobRows([row]).ok);
    assert.equal(parseJobRows([{ ...row, secrets: [1] }]).ok, false);
    assert.equal(parseJobRows([{ ...row, variables: undefined }]).ok, false);
    assert.equal(parseJobRows([{ ...row, pinnedImage: 'docker.io/library/nginx:latest' }]).ok, false);
    assert.equal(parseJobRows([{ ...row, job: { ...row.job, command: [1] } }]).ok, false);
    assert.equal(parseJobRows([{ ...row, job: { ...row.job, schedule: 5 } }]).ok, false);
});

test('rows whose roles or tunnel host have the wrong shape are refused as a whole, before any pass', () => {
    const row = { project: { id: 'p' }, database: { id: 'd' } };
    assert.equal(parseRows([{ ...row, roles: [{ id: 'r', access: 'read' }], tunnelHostname: 'pg-p.example' }]).ok, true);
    // A Service's or Job's role (decision 173) next to a caller's: the whole list would be refused without it.
    assert.equal(parseRows([{ ...row, roles: [{ id: 'r', access: 'read' }, { id: 's', name: 'svc_api', login: true }, { id: 'j', name: 'job_nightly', login: false }] }]).ok, true);
    assert.equal(parseRows([{ ...row, roles: [{ id: 's', name: 'svc_api' }] }]).ok, false, 'whether it logs in is not left out');
    // And a dropped one, in a Database marked as having the cleanup function.
    assert.equal(parseRows([{ ...row, cleanup: true, roles: [{ id: 's', name: 'svc_gone', login: false, dropped: true }] }]).ok, true);
    assert.equal(parseRows([{ ...row, roles: {} }]).ok, false);
    assert.equal(parseRows([{ ...row, roles: [{ id: 1, access: 'read' }] }]).ok, false);
    assert.equal(parseRows([{ ...row, tunnelHostname: 7 }]).ok, false);
});
