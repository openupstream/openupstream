import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keys } from './keys.js';

const env = { OUP_KEYS_URL: 'http://keys.test:8084', OUP_KEYS_TOKEN_FILE: '/var/run/secrets/openupstream/token' };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A key API that answers from `answers` in turn and remembers what it was sent. */
const fake = (answers: (Response | Error)[]) => {
    const sent: { url: string; token: string | null; body: unknown }[] = [];
    let tokenReads = 0;
    const client = keys({
        env,
        retryDelayMs: 1,
        readToken: async (path) => {
            tokenReads += 1;
            return `token-${tokenReads} from ${path}\n`;
        },
        fetch: async (url, init) => {
            sent.push({ url: String(url), token: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) as unknown });
            const answer = answers.shift() ?? new Error('no answer left');
            if (answer instanceof Error) {
                throw answer;
            }
            return answer;
        },
    });
    return { client, sent };
};

test('encrypt sends the value as base64 with its context and the token read from the file, and returns the ciphertext', async () => {
    const { client, sent } = fake([json(200, { ciphertext: 'oupk1.k.1.abc' })]);
    assert.deepEqual(await client.encrypt('site-passwords', 'hunter2 ✓', { user: '42' }), { ok: true, value: 'oupk1.k.1.abc' });
    assert.deepEqual(sent, [
        {
            url: 'http://keys.test:8084/v1/keys/site-passwords/encrypt',
            token: 'Bearer token-1 from /var/run/secrets/openupstream/token',
            body: { plaintext: Buffer.from('hunter2 ✓').toString('base64'), context: { user: '42' } },
        },
    ]);
});

test('decrypt returns the bytes, decryptText the text; without a context none is sent', async () => {
    const plaintext = Buffer.from('hunter2 ✓').toString('base64');
    const { client, sent } = fake([json(200, { plaintext }), json(200, { plaintext })]);
    const bytes = await client.decrypt('main', 'oupk1.k.1.abc');
    assert.ok(bytes.ok);
    assert.deepEqual(Buffer.from(bytes.value), Buffer.from('hunter2 ✓'));
    assert.deepEqual(await client.decryptText('main', 'oupk1.k.1.abc', { user: '42' }), { ok: true, value: 'hunter2 ✓' });
    assert.deepEqual(sent.map((request) => request.body), [{ ciphertext: 'oupk1.k.1.abc' }, { ciphertext: 'oupk1.k.1.abc', context: { user: '42' } }]);
});

test('the token is read again on every call, since the platform replaces the file', async () => {
    const { client, sent } = fake([json(200, { ciphertext: 'a' }), json(200, { ciphertext: 'b' })]);
    await client.encrypt('main', 'x');
    await client.encrypt('main', 'x');
    assert.deepEqual(sent.map((request) => request.token?.slice(0, 14)), ['Bearer token-1', 'Bearer token-2']);
});

test("a refused connection is tried again, as in a container's first second; an answer never is", async () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const retried = fake([refused, refused, json(200, { ciphertext: 'c' })]);
    assert.deepEqual(await retried.client.encrypt('main', 'x'), { ok: true, value: 'c' });
    assert.equal(retried.sent.length, 3);

    const forbidden = fake([json(403, { error: 'this Service has no grant to decrypt with the Key main' }), json(200, { plaintext: '' })]);
    assert.deepEqual(await forbidden.client.decrypt('main', 'oupk1.k.1.abc'), {
        ok: false,
        error: { kind: 'status', status: 403, message: 'this Service has no grant to decrypt with the Key main' },
    });
    assert.equal(forbidden.sent.length, 1);

    const down = keys({ env, retries: 2, retryDelayMs: 1, readToken: async () => 't', fetch: async () => Promise.reject(refused) });
    assert.deepEqual(await down.encrypt('main', 'x'), { ok: false, error: { kind: 'unreachable', message: 'fetch failed' } });
});

test('without a grant the container has no identity, and a value that is too large is not sent', async () => {
    const none = await keys({ env: {} }).encrypt('main', 'x');
    assert.ok(!none.ok);
    assert.equal(none.error.kind, 'no-identity');
    assert.match(none.error.message, /oup key grant/);
    const { client, sent } = fake([]);
    const large = await client.encrypt('main', new Uint8Array(4097));
    assert.ok(!large.ok);
    assert.deepEqual([large.error.kind, sent.length], ['status', 0]);
    assert.match(large.error.message, /at most 4096 bytes/);
});

test('an attempt that is never answered ends at its timeout and is tried again', async () => {
    let attempts = 0;
    const client = keys({
        env,
        retries: 1,
        retryDelayMs: 1,
        timeoutMs: 20,
        readToken: async () => 't',
        fetch: (_url, init) => {
            attempts += 1;
            return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error)));
        },
    });
    const result = await client.encrypt('main', 'x');
    assert.ok(!result.ok);
    assert.deepEqual([result.error.kind, attempts], ['unreachable', 2]);
});
