import { after, before, describe, mock, test } from 'node:test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import assert from 'node:assert/strict';
import { type DnsZone, OpenUpstreamClient, PLATFORM, SITE_ID, componentPath, dnsZoneState, errorMessage, functionEnvSecret, ingressRouteName, isFunctionRows, jobEnvSecret, jobSpecVersion, keysUrl, serviceEnvSecret, servicePrivateName, servicePrivateUrl, isReservedServiceName, ndjsonLines, serviceSpecVersion, txtRecordName, txtText } from './index.js';

test('client defaults to the production API', () => {
    const client = new OpenUpstreamClient({ token: 'x' });
    assert.equal(client.baseUrl, 'https://console.openupstream.com/api');
});

test("with the session cookie, the browser sends the credential: no authorization header, cookies for the same origin only", async (t) => {
    const fetched = mock.method(globalThis, 'fetch', async () => new Response('[]', { headers: { 'content-type': 'application/json' } }));
    t.after(() => fetched.mock.restore());
    const client = new OpenUpstreamClient({ baseUrl: '/api', session: 'cookie' });
    assert.deepEqual(await client.listProjects(), { ok: true, value: [] });
    await client.createProject({ accountId: 'a', name: 'shop' });
    assert.deepEqual(fetched.mock.calls.map((call) => call.arguments[0]), ['/api/v1/projects', '/api/v1/projects']);
    const inits = fetched.mock.calls.map((call) => call.arguments[1] as RequestInit);
    assert.deepEqual(
        inits.map((init) => [init.credentials, init.headers]),
        [
            ['same-origin', {}],
            ['same-origin', { 'content-type': 'application/json' }],
        ],
    );
});

test("Keys are managed under their Project's path; delete answers with the Key pending deletion", async (t) => {
    const key = { id: 'k1', projectId: 'p1', name: 'main', version: 1, state: 'pending-deletion', deletesAt: '2026-12-05T00:00:00.000Z', createdAt: 'c', rotatedAt: 'c' };
    const fetched = mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(key), { headers: { 'content-type': 'application/json' } }));
    t.after(() => fetched.mock.restore());
    const client = new OpenUpstreamClient({ baseUrl: 'https://api.test', token: 'x' });
    await client.listKeys('p1');
    await client.createKey('p1', { name: 'main' });
    await client.getKey('p1', 'k1');
    await client.rotateKey('p1', 'k1');
    assert.deepEqual(await client.deleteKey('p1', 'k1'), { ok: true, value: key });
    await client.restoreKey('p1', 'k1');
    await client.putKeyGrant('p1', 'k1', 's1', { access: 'encrypt' });
    await client.deleteKeyGrant('p1', 'k1', 's1');
    assert.deepEqual(
        fetched.mock.calls.map((call) => [(call.arguments[1] as RequestInit).method, call.arguments[0], (call.arguments[1] as RequestInit).body]),
        [
            ['GET', 'https://api.test/v1/projects/p1/keys', undefined],
            ['POST', 'https://api.test/v1/projects/p1/keys', '{"name":"main"}'],
            ['GET', 'https://api.test/v1/projects/p1/keys/k1', undefined],
            ['POST', 'https://api.test/v1/projects/p1/keys/k1/rotate', undefined],
            ['DELETE', 'https://api.test/v1/projects/p1/keys/k1', undefined],
            ['POST', 'https://api.test/v1/projects/p1/keys/k1/restore', undefined],
            ['PUT', 'https://api.test/v1/projects/p1/keys/k1/grants/s1', '{"access":"encrypt"}'],
            ['DELETE', 'https://api.test/v1/projects/p1/keys/k1/grants/s1', undefined],
        ],
    );
});

test("Functions are managed under their Project's path; a component goes up as its raw bytes", async (t) => {
    const fetched = mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) =>
        init?.method === 'DELETE' ? new Response(null, { status: 202 }) : new Response('{}', { headers: { 'content-type': 'application/json' } }),
    );
    t.after(() => fetched.mock.restore());
    const client = new OpenUpstreamClient({ baseUrl: 'https://api.test', token: 'x' });
    const bytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00]);
    await client.uploadFunctionComponent('p1', bytes);
    await client.listFunctions('p1');
    await client.getFunction('p1', 'f1');
    await client.createFunction('p1', { name: 'router', component: `sha256:${'a'.repeat(64)}`, origins: ['site'] });
    await client.updateFunction('p1', 'f1', { memoryMb: 128 });
    assert.deepEqual(await client.deleteFunction('p1', 'f1'), { ok: true, value: undefined });
    await client.createRoute('p1', 'd1', { pathPrefix: '/', functionId: 'f1' });
    const calls = fetched.mock.calls.map((call) => {
        const init = call.arguments[1] as RequestInit & { headers: Record<string, string> };
        return [init.method, call.arguments[0], init.headers['content-type'], init.body];
    });
    assert.deepEqual(calls.slice(1), [
        ['GET', 'https://api.test/v1/projects/p1/functions', undefined, undefined],
        ['GET', 'https://api.test/v1/projects/p1/functions/f1', undefined, undefined],
        ['POST', 'https://api.test/v1/projects/p1/functions', 'application/json', `{"name":"router","component":"sha256:${'a'.repeat(64)}","origins":["site"]}`],
        ['PATCH', 'https://api.test/v1/projects/p1/functions/f1', 'application/json', '{"memoryMb":128}'],
        ['DELETE', 'https://api.test/v1/projects/p1/functions/f1', undefined, undefined],
        ['POST', 'https://api.test/v1/projects/p1/domains/d1/routes', 'application/json', '{"pathPrefix":"/","functionId":"f1"}'],
    ]);
    const [method, url, contentType, body] = calls[0] ?? [];
    assert.deepEqual([method, url, contentType], ['POST', 'https://api.test/v1/projects/p1/function-components', 'application/wasm']);
    assert.ok(body instanceof Uint8Array);
    assert.deepEqual(Buffer.from(body), bytes, 'the bytes themselves, not JSON');
});

test("a Function's log is a stream from its own path", async (t) => {
    const entry = { pod: 'function-runner-a', site: 'hetzner-fsn1', time: '2026-12-01T10:00:00Z', line: 'request 200 done (3 ms, 1 ms CPU)', previous: false };
    const fetched = mock.method(globalThis, 'fetch', async () => new Response(`${JSON.stringify(entry)}\n`, { headers: { 'content-type': 'application/x-ndjson' } }));
    t.after(() => fetched.mock.restore());
    const client = new OpenUpstreamClient({ baseUrl: 'https://api.test', token: 'x' });
    const logs = await client.functionLogs('p1', 'f1', { tail: 5, follow: true });
    assert.ok(logs.ok);
    const entries = [];
    for await (const value of logs.value) {
        entries.push(value);
    }
    assert.deepEqual(entries, [entry]);
    assert.equal(fetched.mock.calls[0]?.arguments[0], 'https://api.test/v1/projects/p1/functions/f1/logs?tail=5&follow=true');
});

test("a Project's usage is read from its own path", async (t) => {
    const usage = { measuredAt: '2026-11-15T10:00:00.000Z', measured: false, resources: [] };
    const fetched = mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(usage), { headers: { 'content-type': 'application/json' } }));
    t.after(() => fetched.mock.restore());
    const client = new OpenUpstreamClient({ baseUrl: 'https://api.test', token: 'x' });
    assert.deepEqual(await client.getUsage('p 1'), { ok: true, value: usage });
    assert.equal(fetched.mock.calls[0]?.arguments[0], 'https://api.test/v1/projects/p%201/usage');
});

test('the Sites are read from their own path', async (t) => {
    const sites = [{ id: 'home-a', description: 'Home VM A', default: true }];
    const fetched = mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(sites), { headers: { 'content-type': 'application/json' } }));
    t.after(() => fetched.mock.restore());
    const client = new OpenUpstreamClient({ baseUrl: 'https://api.test', token: 'x' });
    assert.deepEqual(await client.listSites(), { ok: true, value: sites });
    assert.equal(fetched.mock.calls[0]?.arguments[0], 'https://api.test/v1/sites');
});

test('a Site id is a Kubernetes label value', () => {
    for (const id of ['hetzner-fsn1', 'eu-central-1a', 'Home_VM.2', 'a']) {
        assert.ok(SITE_ID.test(id), id);
    }
    for (const id of ['', '-a', 'a-', 'a b', 'x'.repeat(64), 'ü']) {
        assert.ok(!SITE_ID.test(id), id);
    }
});

test('the TXT ownership proof lives under _openupstream', () => {
    assert.equal(txtRecordName('shop.example.com'), '_openupstream.shop.example.com');
});

describe('API calls', () => {
    let server: Server;
    let client: OpenUpstreamClient;
    const seen: { method: string | undefined; url: string | undefined; auth: string | undefined; body: string }[] = [];

    before(async () => {
        server = createServer((req, res) => {
            let body = '';
            req.on('data', (chunk) => (body += chunk));
            req.on('end', () => {
                seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
                if (req.url === '/v1/projects' && req.method === 'POST') {
                    res.writeHead(409, { 'content-type': 'application/json' });
                    res.end('{"error":"a Project named shop exists"}');
                } else if (req.method === 'DELETE') {
                    res.writeHead(202);
                    res.end();
                } else if (req.url === '/v1/projects/truncated') {
                    res.writeHead(500, { 'content-type': 'application/json' });
                    res.end('{"error": "intern');
                } else if (req.url === '/v1/projects') {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end('[]');
                } else {
                    res.writeHead(502, { 'content-type': 'text/html' });
                    res.end('<html>bad gateway</html>');
                }
            });
        });
        await new Promise<void>((resolve) => server.listen(0, resolve));
        client = new OpenUpstreamClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'tok' });
    });

    after(() => {
        server.close();
    });

    test('answers come back as values, with the token sent', async () => {
        assert.deepEqual(await client.listProjects(), { ok: true, value: [] });
        assert.deepEqual(await client.deleteDatabase('p', 'd'), { ok: true, value: undefined });
        assert.equal(seen[0]?.auth, 'Bearer tok');
        assert.equal(seen[1]?.url, '/v1/projects/p/databases/d');
    });

    test('Buckets live under their Project', async () => {
        assert.deepEqual(await client.deleteBucket('p', 'b'), { ok: true, value: undefined });
        assert.deepEqual([seen.at(-1)?.method, seen.at(-1)?.url], ['DELETE', '/v1/projects/p/buckets/b']);
        await client.createBucket('p', { name: 'shop-assets' });
        assert.deepEqual([seen.at(-1)?.method, seen.at(-1)?.url, seen.at(-1)?.body], ['POST', '/v1/projects/p/buckets', '{"name":"shop-assets"}']);
    });

    test('Routes live under their Domain', async () => {
        await client.createRoute('p', 'd', { pathPrefix: '/docs', bucketId: 'b', spaFallback: true });
        assert.deepEqual(
            [seen.at(-1)?.method, seen.at(-1)?.url, seen.at(-1)?.body],
            ['POST', '/v1/projects/p/domains/d/routes', '{"pathPrefix":"/docs","bucketId":"b","spaFallback":true}'],
        );
        assert.deepEqual(await client.deleteRoute('p', 'd', 'r'), { ok: true, value: undefined });
        assert.equal(seen.at(-1)?.url, '/v1/projects/p/domains/d/routes/r');
    });

    test("refusals carry the API's message; other failures the status text", async () => {
        assert.deepEqual(await client.createProject({ accountId: 'a', name: 'shop' }), {
            ok: false,
            error: { status: 409, message: 'a Project named shop exists' },
        });
        assert.equal(seen.at(-1)?.body, '{"accountId":"a","name":"shop"}');
        assert.deepEqual(await client.getProject('x'), { ok: false, error: { status: 502, message: 'Bad Gateway' } });
        assert.deepEqual(await client.getProject('truncated'), {
            ok: false,
            error: { status: 500, message: 'Internal Server Error' },
        });
    });

    test('an unreachable API is an error, not an exception', async () => {
        const down = new OpenUpstreamClient({ baseUrl: 'http://127.0.0.1:9', token: 't' });
        const result = await down.listProjects();
        assert.equal(result.ok, false);
        assert.equal(!result.ok && result.error.status, 0);
    });
});

test("an error names each field the API's issues name", () => {
    assert.equal(
        errorMessage({ error: 'invalid request', issues: [{ path: 'name', message: 'a DNS label: lowercase letters, digits and hyphens' }] }, 'Bad Request'),
        'invalid request (name: a DNS label: lowercase letters, digits and hyphens)',
    );
    assert.equal(errorMessage({ error: 'invalid request', issues: [{ path: '', message: 'a' }, { message: 'b' }, 'junk'] }, 'Bad Request'), 'invalid request (a; b)');
    assert.equal(errorMessage({ error: 'a Project named shop exists' }, 'Conflict'), 'a Project named shop exists');
    assert.equal(errorMessage(undefined, 'Bad Gateway'), 'Bad Gateway');
});


test('NDJSON is read line by line across chunks, and stopping early cancels the body', async () => {
    const encoder = new TextEncoder();
    const chunks = ['{"line":"a"}\n{"li', 'ne":"b"}\n\n{"line":"c"}'];
    const bodyOf = (onCancel: () => void = () => undefined) =>
        new ReadableStream<Uint8Array>({
            pull(controller) {
                const next = chunks[sent++];
                if (next === undefined) {
                    controller.close();
                } else {
                    controller.enqueue(encoder.encode(next));
                }
            },
            cancel: onCancel,
        });
    let sent = 0;
    const lines: string[] = [];
    for await (const entry of ndjsonLines<{ line: string }>(bodyOf())) {
        lines.push(entry.line);
    }
    assert.deepEqual(lines, ['a', 'b', 'c']);

    sent = 0;
    let cancelled = false;
    for await (const entry of ndjsonLines<{ line: string }>(bodyOf(() => (cancelled = true)))) {
        assert.equal(entry.line, 'a');
        break;
    }
    assert.equal(cancelled, true);
});

test('a grant on a Key is part of a spec version only when there is one, so rows from before Keys keep theirs', () => {
    const service = { id: 's', name: 'api', image: 'i', imageDigest: 'd', replicas: 1, memoryMb: 256, cpuMillicores: 250, port: 8080 };
    const row = { service, pinnedImage: 'i@d', site: 'site-1', secrets: [], variables: {}, envVersion: 'v1', databases: [] };
    assert.equal(serviceSpecVersion({ ...row, keyAccess: false }), serviceSpecVersion(row));
    assert.notEqual(serviceSpecVersion({ ...row, keyAccess: true }), serviceSpecVersion(row));
    const job = { id: 'j', name: 'apply', image: 'i', imageDigest: 'd', command: null, args: null, memoryMb: 256, cpuMillicores: 250, timeoutSeconds: 60, schedule: null, timeZone: null };
    const jobRow = { job, pinnedImage: 'i@d', site: 'site-1', databases: [], secrets: [], variables: {} };
    assert.equal(jobSpecVersion({ ...jobRow, keyAccess: false }), jobSpecVersion(jobRow));
    assert.notEqual(jobSpecVersion({ ...jobRow, keyAccess: true }), jobSpecVersion(jobRow));
    assert.equal(keysUrl(), 'http://control-plane.project-00000000-0000-4000-8000-000000000002.svc.cluster.local:8084');
});

test("a definition's Secrets and Variables are part of its spec version", () => {
    const service = { id: 's', name: 'api', image: 'i', imageDigest: 'd', replicas: 1, memoryMb: 256, cpuMillicores: 250, port: 8080 };
    const row = { service, pinnedImage: 'i@d', site: 'site-1', databases: [], secrets: ['A'], variables: { X: '1', Y: '2' }, envVersion: 'e1' };
    assert.equal(serviceSpecVersion({ ...row, variables: { Y: '2', X: '1' } }), serviceSpecVersion(row), 'whatever order the map has');
    assert.notEqual(serviceSpecVersion({ ...row, variables: { X: '1', Y: '3' } }), serviceSpecVersion(row));
    assert.notEqual(serviceSpecVersion({ ...row, secrets: ['A', 'B'] }), serviceSpecVersion(row));
    assert.notEqual(serviceSpecVersion({ ...row, envVersion: 'e2' }), serviceSpecVersion(row));

    const job = { id: 'j', name: 'apply', image: 'i', imageDigest: 'd', command: null, args: null, memoryMb: 256, cpuMillicores: 250, timeoutSeconds: 60, schedule: null, timeZone: null };
    const jobRow = { job, pinnedImage: 'i@d', site: 'site-1', databases: [], secrets: ['A'], variables: { X: '1' } };
    assert.notEqual(jobSpecVersion({ ...jobRow, secrets: [] }), jobSpecVersion(jobRow));
    assert.notEqual(jobSpecVersion({ ...jobRow, variables: { X: '2' } }), jobSpecVersion(jobRow));
    assert.equal(serviceEnvSecret({ id: 's' }), 'svc-s-env');
    assert.equal(jobEnvSecret({ id: 'j' }), 'job-j-env');
    assert.equal(functionEnvSecret({ id: 'f' }), 'fn-f-env');
});

test("a Function's names and rows (decision 216)", () => {
    assert.equal(ingressRouteName('d', { kind: 'bucket', id: 'b' }), 'domain-d-bucket-b');
    assert.equal(ingressRouteName('d', { kind: 'service', id: 's' }), 'domain-d-svc-s');
    assert.equal(ingressRouteName('d', { kind: 'function', id: 'f' }), 'domain-d-fn-f');
    assert.equal(componentPath('p', `sha256:${'a'.repeat(64)}`), `/components/p/sha256:${'a'.repeat(64)}`);
    const row = {
        id: 'f',
        projectId: 'p',
        componentDigest: `sha256:${'a'.repeat(64)}`,
        memoryMb: 64,
        cpuMs: 50,
        timeoutMs: 30000,
        concurrency: 10,
        secrets: ['A'],
        variables: { B: '1' },
        envVersion: '',
        origins: [
            { name: 'site', kind: 'bucket', bucketId: 'b', bucketName: 'site' },
            { name: 'api', kind: 'service', serviceId: 's', port: 8080 },
        ],
    };
    assert.ok(isFunctionRows([row]));
    assert.ok(!isFunctionRows([{ ...row, origins: [{ name: 'api', kind: 'service', serviceId: 's' }] }]));
    assert.ok(!isFunctionRows([{ ...row, variables: { B: 1 } }]));
    const { concurrency: _concurrency, ...withoutConcurrency } = row;
    assert.ok(!isFunctionRows([withoutConcurrency]), 'a row without its concurrency (decision 227)');
    assert.ok(!isFunctionRows(row));
});

test("a Service's private address is its name and port; a worker and a name the platform uses have none (decision 233)", () => {
    const projectId = '11111111-1111-4111-8111-111111111111';
    assert.equal(servicePrivateUrl({ name: 'api', port: 8080, projectId }), 'http://api:8080');
    assert.equal(servicePrivateName({ name: 'api', port: 8080, projectId }), 'api');
    assert.equal(servicePrivateUrl({ name: 'api', port: null, projectId }), null);
    assert.equal(servicePrivateUrl({ name: 'api', port: 8080, projectId: PLATFORM.project.id }), null, "never in the control plane's namespace");
    for (const name of ['function-runner', 'garage-web', 'database-tunnel', 'svc-a', 'db-1']) {
        assert.ok(isReservedServiceName(name), name);
        assert.equal(servicePrivateName({ name, port: 8080, projectId }), undefined);
        assert.equal(servicePrivateUrl({ name, port: 8080, projectId }), null);
    }
    for (const name of ['svc', 'db', 'database', 'services', 'garage', 'web']) {
        assert.ok(!isReservedServiceName(name), name);
    }
});

test('what became of Messages is asked for with only what was given, and an address is escaped', async (t) => {
    const fetched = mock.method(globalThis, 'fetch', async () => new Response('[]', { headers: { 'content-type': 'application/json' } }));
    t.after(() => fetched.mock.restore());
    const client = new OpenUpstreamClient({ baseUrl: 'https://api.test', token: 'x' });
    await client.listMailEvents('p');
    await client.listMailEvents('p', { limit: 5, messageId: 'm', recipient: 'a+b@c.example', type: 'bounced' });
    await client.deleteMailSuppression('p', 'a/b@c.example');
    assert.deepEqual(
        fetched.mock.calls.map((call) => String(call.arguments[0])),
        ['https://api.test/v1/projects/p/mail/events', 'https://api.test/v1/projects/p/mail/events?limit=5&message=m&recipient=a%2Bb%40c.example&type=bounced', 'https://api.test/v1/projects/p/mail/suppressions/a%2Fb%40c.example'],
    );
});

test('a DNS zone is in use only once it is verified, at the nameservers and delegated to them alone', () => {
    const verification = { state: 'verified', verifiedAt: '2026-12-31T00:00:00.000Z', by: 'txt' } as const;
    const state = (zone: object) => dnsZoneState({ verification, publication: { state: 'published', reason: null }, delegation: null, ...zone } as DnsZone);
    const delegation = (name: string) => ({ delegation: { state: name, nameservers: [], checkedAt: '2026-12-31T00:00:00.000Z' } });
    assert.equal(state({ ...delegation('active'), verification: { state: 'pending' }, publication: null }), 'pending');
    assert.equal(state({ ...delegation('active'), publication: { state: 'waiting', reason: null } }), 'publishing');
    assert.equal(state({ ...delegation('active'), publication: { state: 'refused', reason: 'x' } }), 'refused');
    assert.equal(state({}), 'nameservers');
    assert.equal(state(delegation('elsewhere')), 'nameservers');
    assert.equal(state(delegation('partly')), 'partly');
    assert.equal(state(delegation('active')), 'active');
});

test('the text of a TXT record is taken out of the quotes dig and DNS providers show it in', () => {
    assert.equal(txtText('v=spf1 -all'), 'v=spf1 -all');
    assert.equal(txtText(' "v=spf1 -all" '), 'v=spf1 -all');
    assert.equal(txtText('"v=DKIM1; p=AAA" "BBB"'), 'v=DKIM1; p=AAABBB');
    assert.equal(txtText(String.raw`"a \"b\" \\ \059"`), String.raw`a "b" \ ;`);
    assert.equal(txtText('say "hi"'), 'say "hi"');
    assert.equal(txtText('"a" b "c"'), '"a" b "c"');
});
