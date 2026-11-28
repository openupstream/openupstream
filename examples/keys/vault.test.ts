import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Entry, type KeyClient, parseInput, revealed, shortCiphertext, vaultHandler } from './vault.js';

const entries = new Map<string, Entry>();
/** A key client like a Service with the grant `encrypt` only has: decrypting is refused by the platform. */
const encryptOnly: KeyClient = {
    encrypt: async (key, plaintext, context) =>
        key === 'demo'
            ? { ok: true, value: `oupk1.11111111-1111-4111-8111-111111111111.2.${Buffer.from(`${plaintext}|${context['user']}`).toString('base64url')}` }
            : { ok: false, error: { kind: 'status', status: 404, message: 'not found' } },
    decryptText: async () => ({ ok: false, error: { kind: 'status', status: 403, message: 'this Service has no grant to decrypt with the Key demo' } }),
};
let server: Server;
let base: string;

before(async () => {
    server = createServer((request, response) =>
        void vaultHandler({
            store: {
                put: async (user, ciphertext) => void entries.set(user, { user, ciphertext, storedAt: '2026-11-29T00:00:00.000Z' }),
                get: async (user) => entries.get(user),
                list: async () => [...entries.values()],
            },
            keys: encryptOnly,
            keyName: 'demo',
        })(request, response),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
    server.close();
});

const post = (path: string, body?: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });

test('a password is stored as a ciphertext bound to its user, and the list never shows a value', async () => {
    const stored = await post('/api/passwords', { user: 'ada', password: 'hunter2' });
    assert.equal(stored.status, 201);
    assert.deepEqual(await stored.json(), { user: 'ada', ciphertext: 'oupk1.11111111-1111-4111-8111-111111111111.2.…' });
    assert.equal(Buffer.from(entries.get('ada')?.ciphertext.split('.')[3] ?? '', 'base64url').toString(), 'hunter2|ada', 'the user is the context');
    const listed = await (await fetch(`${base}/api/passwords`)).text();
    assert.equal(listed.includes('hunter2') || listed.includes(Buffer.from('hunter2|ada').toString('base64url')), false);
    assert.deepEqual(JSON.parse(listed), [{ user: 'ada', ciphertext: 'oupk1.11111111-1111-4111-8111-111111111111.2.…', storedAt: '2026-11-29T00:00:00.000Z' }]);
});

test('the Service cannot read a password back: the platform refuses it, and the refusal is passed on', async () => {
    const refused = await post('/api/passwords/ada/reveal');
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: 'the platform did not decrypt: this Service has no grant to decrypt with the Key demo' });
    assert.equal((await post('/api/passwords/nobody/reveal')).status, 404);
});

test('input is checked, and the page and the health check answer', async () => {
    for (const body of [{ user: 'Ada', password: 'x' }, { user: 'ada' }, { user: 'ada', password: '' }, { user: 'ada', password: 'x'.repeat(1025) }, '{not json', '[]']) {
        assert.equal((await post('/api/passwords', body)).status, 400, JSON.stringify(body).slice(0, 30));
    }
    assert.equal((await post('/api/passwords', { user: 'ada', password: 'x', pad: 'x'.repeat(9000) })).status, 413);
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.match(await (await fetch(base)).text(), /may only <strong>encrypt<\/strong>/);
    assert.equal((await fetch(`${base}/nothing`)).status, 404);
});

test('helpers: what is parsed, shown and printed', () => {
    assert.deepEqual(parseInput('{"user":"ada.l-1","password":"p w"}'), { user: 'ada.l-1', password: 'p w' });
    assert.equal(typeof parseInput('null'), 'string');
    assert.equal(shortCiphertext('oupk1.k.3.SECRETDATA'), 'oupk1.k.3.…');
    assert.equal(revealed('ada', 'hunter2'), 'ada: 7 characters, starting with "h"');
});
