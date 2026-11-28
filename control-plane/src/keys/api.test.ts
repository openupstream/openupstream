import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Authenticate } from '../internal/auth.js';
import { err, ok } from '../result.js';
import { KEY_API_LIMITS, type KeyApi, REFUSAL_LOG_MS, REVIEW_MEMORY_MS, callerOf, createKeyApiServer, keyCall, refusalLog, rememberingAuthenticator } from './api.js';
import type { CallableKey, KeyCaller } from './store.js';

const projectId = '11111111-1111-4111-8111-111111111111';
const apiService = '22222222-2222-4222-8222-222222222222';
const workerService = '33333333-3333-4333-8333-333333333333';
const keyId = '44444444-4444-4444-8444-444444444444';
const username = (name: string, project = projectId) => `system:serviceaccount:project-${project}:${name}`;

test('a caller is the Service or Job its ServiceAccount is named after, in its Project', () => {
    assert.deepEqual(callerOf(username(`svc-${apiService}`)), { projectId, holder: 'service', id: apiService });
    assert.deepEqual(callerOf(username(`job-${apiService}`)), { projectId, holder: 'job', id: apiService });
    for (const other of [
        username('default'),
        username('svc-not-an-id'),
        `system:serviceaccount:openupstream-system:svc-${apiService}`,
        `system:serviceaccount:project-x:svc-${apiService}`,
        `system:node:project-${projectId}:svc-${apiService}`,
        `${username(`svc-${apiService}`)}:more`,
        `svc-${apiService}`,
        '',
    ]) {
        assert.equal(callerOf(other), undefined, other);
    }
});

/** One Key, `main`, at version 2; the API Service may encrypt, the worker decrypt, the Job `both`. */
const fake = (state: CallableKey['state'] = 'active') => {
    const versions = new Map([[1, randomBytes(32)], [2, randomBytes(32)]]);
    const grants = new Map<string, CallableKey['access']>([[apiService, 'encrypt'], [workerService, 'decrypt'], ['job', 'both']]);
    const api: KeyApi = {
        authenticate: async () => err({ kind: 'unauthenticated', reason: 'unused' }),
        keyForCall: async (caller, name) =>
            name === 'main' && caller.projectId === projectId ? { id: keyId, state, version: 2, access: grants.get(caller.holder === 'job' ? 'job' : caller.id) } : undefined,
        openMaterial: async (_project, id, version) => {
            const material = id === keyId ? versions.get(version) : undefined;
            return material === undefined ? err({ kind: 'not-found' }) : ok(material);
        },
    };
    return { api, versions };
};
const asApi: KeyCaller = { projectId, holder: 'service', id: apiService };
const asWorker: KeyCaller = { projectId, holder: 'service', id: workerService };
const asJob: KeyCaller = { projectId, holder: 'job', id: apiService };
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

test('one Service encrypts, another decrypts with the same context; neither can do the other', async () => {
    const { api } = fake();
    const encrypted = await keyCall(api, asApi, 'main', 'encrypt', { plaintext: b64('hunter2'), context: { user: '42' } });
    assert.equal(encrypted.status, 200);
    const { ciphertext } = encrypted.body as { ciphertext: string };
    assert.match(ciphertext, new RegExp(`^oupk1\\.${keyId}\\.2\\.`), 'the newest version encrypts');

    assert.deepEqual(await keyCall(api, asWorker, 'main', 'decrypt', { ciphertext, context: { user: '42' } }), { status: 200, body: { plaintext: b64('hunter2') } });
    assert.equal((await keyCall(api, asApi, 'main', 'decrypt', { ciphertext, context: { user: '42' } })).status, 403);
    assert.equal((await keyCall(api, asWorker, 'main', 'encrypt', { plaintext: b64('x') })).status, 403);
    // `both` does both.
    const again = await keyCall(api, asJob, 'main', 'encrypt', { plaintext: b64('x') });
    assert.equal((await keyCall(api, asJob, 'main', 'decrypt', again.body)).status, 200);
});

test('a caller without a grant: 403; a Key the Project has not: 404; a Key pending deletion: 409', async () => {
    const stranger: KeyCaller = { projectId, holder: 'service', id: '99999999-9999-4999-8999-999999999999' };
    assert.equal((await keyCall(fake().api, stranger, 'main', 'encrypt', { plaintext: b64('x') })).status, 403);
    assert.equal((await keyCall(fake().api, asApi, 'other', 'encrypt', { plaintext: b64('x') })).status, 404);
    assert.equal((await keyCall(fake().api, { ...asApi, projectId: '55555555-5555-4555-8555-555555555555' }, 'main', 'encrypt', { plaintext: b64('x') })).status, 404);
    assert.equal((await keyCall(fake('pending-deletion').api, asApi, 'main', 'encrypt', { plaintext: b64('x') })).status, 409);
    // The grant is checked first, so a pending Key says nothing to a caller without one.
    assert.equal((await keyCall(fake('pending-deletion').api, stranger, 'main', 'decrypt', { ciphertext: 'x' })).status, 403);
});

test('an older version still decrypts after a rotation', async () => {
    const { api, versions } = fake();
    const newest = versions.get(2);
    versions.delete(2);
    const old = await keyCall({ ...api, keyForCall: async () => ({ id: keyId, state: 'active', version: 1, access: 'both' }) }, asJob, 'main', 'encrypt', { plaintext: b64('old') });
    versions.set(2, newest ?? randomBytes(32));
    assert.match((old.body as { ciphertext: string }).ciphertext, /\.1\.[^.]+$/);
    assert.deepEqual(await keyCall(api, asJob, 'main', 'decrypt', old.body), { status: 200, body: { plaintext: b64('old') } });
});

test('every ciphertext that does not decrypt gets the same 400, whatever was wrong', async () => {
    const { api } = fake();
    const { ciphertext } = (await keyCall(api, asJob, 'main', 'encrypt', { plaintext: b64('x'), context: { user: '42' } })).body as { ciphertext: string };
    const answers = await Promise.all(
        [
            { ciphertext, context: { user: '43' } },
            { ciphertext },
            { ciphertext: ciphertext.replace(keyId, '66666666-6666-4666-8666-666666666666'), context: { user: '42' } },
            { ciphertext: ciphertext.replace(`.2.`, '.9.'), context: { user: '42' } },
            { ciphertext: 'not a ciphertext', context: { user: '42' } },
            { ciphertext: `${ciphertext.slice(0, -2)}AA`, context: { user: '42' } },
        ].map((body) => keyCall(api, asJob, 'main', 'decrypt', body)),
    );
    assert.deepEqual([...new Set(answers.map((answer) => JSON.stringify(answer)))].length, 1);
    assert.equal(answers[0]?.status, 400);
});

test('bodies are checked: base64, at most 4096 bytes, a context of strings within its limits, nothing else', async () => {
    const { api } = fake();
    const encrypt = (body: unknown) => keyCall(api, asApi, 'main', 'encrypt', body);
    assert.equal((await encrypt({ plaintext: randomBytes(4096).toString('base64') })).status, 200);
    assert.equal((await encrypt({ plaintext: '' })).status, 200, 'an empty value');
    for (const body of [
        { plaintext: randomBytes(4097).toString('base64') },
        { plaintext: 'not base64!' },
        { plaintext: 'YQ' },
        {},
        { plaintext: b64('x'), context: { n: 1 } },
        { plaintext: b64('x'), context: { a: 'x'.repeat(1024) } },
        { plaintext: b64('x'), extra: true },
        'text',
        null,
    ]) {
        assert.equal((await encrypt(body)).status, 400, JSON.stringify(body).slice(0, 40));
    }
    assert.equal((await keyCall(api, asWorker, 'main', 'decrypt', { ciphertext: 7 })).status, 400);
});

test('a review is remembered for a minute by its token, a refusal never', async () => {
    let now = 1_000_000;
    const reviews: string[] = [];
    const authenticate: Authenticate = async (token) => {
        reviews.push(token);
        return token.startsWith('good') ? ok({ username: `user-of-${token}` }) : err({ kind: 'unauthenticated', reason: 'bad' });
    };
    const remembering = rememberingAuthenticator(authenticate, () => now);
    assert.deepEqual(await remembering('good-1'), { ok: true, value: { username: 'user-of-good-1' } });
    now += REVIEW_MEMORY_MS - 1;
    assert.deepEqual(await remembering('good-1'), { ok: true, value: { username: 'user-of-good-1' } });
    assert.deepEqual(await remembering('good-2'), { ok: true, value: { username: 'user-of-good-2' } });
    assert.deepEqual(reviews, ['good-1', 'good-2'], 'one review per token');
    now += 1;
    await remembering('good-1');
    assert.deepEqual(reviews, ['good-1', 'good-2', 'good-1'], 'asked again once the minute is over');
    await remembering('bad');
    await remembering('bad');
    assert.deepEqual(reviews.slice(3), ['bad', 'bad']);
});

let server: Server;
let base: string;
const tokens: Record<string, string> = { 'api-token': username(`svc-${apiService}`), 'worker-token': username(`svc-${workerService}`), 'operator-token': 'system:serviceaccount:openupstream-system:services-operator' };
let reviewFails = false;

before(async () => {
    server = createKeyApiServer({
        ...fake().api,
        authenticate: async (token) => {
            if (reviewFails) {
                return err({ kind: 'review-failed', message: 'the API server is away' });
            }
            const name = tokens[token];
            return name === undefined ? err({ kind: 'unauthenticated', reason: 'unknown' }) : ok({ username: name });
        },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
    server.close();
});

const post = (path: string, token: string | undefined, body: string, method = 'POST') =>
    fetch(`${base}${path}`, { method, headers: { ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body }) });

test('over HTTP: a pod encrypts with its token, another decrypts', async () => {
    const encrypted = await post('/v1/keys/main/encrypt', 'api-token', JSON.stringify({ plaintext: b64('over http'), context: { user: '1' } }));
    assert.equal(encrypted.status, 200);
    const { ciphertext } = (await encrypted.json()) as { ciphertext: string };
    const decrypted = await post('/v1/keys/main/decrypt', 'worker-token', JSON.stringify({ ciphertext, context: { user: '1' } }));
    assert.deepEqual([decrypted.status, await decrypted.json()], [200, { plaintext: b64('over http') }]);
});

test('over HTTP: no token, an unknown token and a ServiceAccount that is no Service or Job: 401; the review failing: 503', async () => {
    const body = JSON.stringify({ plaintext: b64('x') });
    assert.equal((await post('/v1/keys/main/encrypt', undefined, body)).status, 401);
    assert.equal((await post('/v1/keys/main/encrypt', 'stolen', body)).status, 401);
    assert.equal((await post('/v1/keys/main/encrypt', 'operator-token', body)).status, 401);
    reviewFails = true;
    const unavailable = await post('/v1/keys/main/encrypt', 'api-token', body);
    reviewFails = false;
    assert.equal(unavailable.status, 503);
});

test('over HTTP: two routes and nothing else, POST only, small JSON bodies only', async () => {
    const body = JSON.stringify({ plaintext: b64('x') });
    for (const path of ['/', '/v1/keys', '/v1/keys/main', '/v1/keys/main/rewrap', '/v1/keys/Main/encrypt', '/v1/projects', '/v1/keys/main/encrypt/x']) {
        assert.equal((await post(path, 'api-token', body)).status, 404, path);
    }
    const get = await post('/v1/keys/main/encrypt', 'api-token', '', 'GET');
    assert.deepEqual([get.status, get.headers.get('allow')], [405, 'POST']);
    assert.equal((await post('/v1/keys/main/encrypt', 'api-token', '{not json')).status, 400);
    assert.equal((await post('/v1/keys/main/encrypt', 'api-token', JSON.stringify({ plaintext: 'A'.repeat(17 * 1024) }))).status, 400);
});

test('a Key deleted between the two reads of a call: 409, not an error', async () => {
    const { api } = fake();
    const racing: KeyApi = { ...api, openMaterial: async () => err({ kind: 'pending-deletion' }) };
    assert.equal((await keyCall(racing, asApi, 'main', 'encrypt', { plaintext: b64('x') })).status, 409);
    const { ciphertext } = (await keyCall(api, asJob, 'main', 'encrypt', { plaintext: b64('x') })).body as { ciphertext: string };
    assert.equal((await keyCall(racing, asWorker, 'main', 'decrypt', { ciphertext })).status, 409);
});

test('refused tokens are logged once per interval with their count, not one line each', () => {
    let now = 50_000;
    const lines: Record<string, unknown>[] = [];
    const refusals = refusalLog(() => now);
    const log = (entry: Record<string, unknown>) => lines.push(entry);
    for (let n = 0; n < 1000; n++) {
        refusals.note(log, { kind: 'unauthenticated' });
    }
    assert.deepEqual(lines.map((line) => line['count']), [1]);
    now += REFUSAL_LOG_MS;
    refusals.note(log, { kind: 'unauthenticated' });
    assert.deepEqual(lines.map((line) => line['count']), [1, 1000]);
});

test('the server drops slow and idle connections long before Node would, and caps how many it holds', () => {
    assert.deepEqual(
        [server.headersTimeout, server.requestTimeout, server.keepAliveTimeout, server.maxConnections],
        [KEY_API_LIMITS.headersTimeoutMs, KEY_API_LIMITS.requestTimeoutMs, KEY_API_LIMITS.keepAliveTimeoutMs, KEY_API_LIMITS.maxConnections],
    );
    assert.ok(KEY_API_LIMITS.requestTimeoutMs <= 10_000 && KEY_API_LIMITS.maxConnections <= 5_000);
});
