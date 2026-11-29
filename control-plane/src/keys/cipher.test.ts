import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { associatedData, contextProblem, decrypt, encrypt, parseCiphertext } from './cipher.js';

const material = randomBytes(32);
const keyId = '7b0c1c0e-5d0a-4a43-9f3e-000000000001';
const otherKeyId = '7b0c1c0e-5d0a-4a43-9f3e-000000000002';
const opened = (ciphertext: string, key = material, context = {}) => {
    const header = parseCiphertext(ciphertext);
    assert.ok(header.ok);
    return decrypt(key, header.value, context);
};

test('a value comes back with the same Key, version and context; the ciphertext names its Key and version', () => {
    const plaintext = Buffer.from('s3cr3t ✓ pass', 'utf8');
    const ciphertext = encrypt(material, keyId, 3, plaintext, { user: '42', site: 'freelance.de' });
    assert.match(ciphertext, new RegExp(`^oupk1\\.${keyId}\\.3\\.[A-Za-z0-9_-]+$`));
    assert.equal(ciphertext.includes(plaintext.toString('base64url')), false);
    const header = parseCiphertext(ciphertext);
    assert.ok(header.ok);
    assert.deepEqual({ keyId: header.value.keyId, version: header.value.version }, { keyId, version: 3 });
    assert.deepEqual(decrypt(material, header.value, { user: '42', site: 'freelance.de' }), { ok: true, value: plaintext });
    // An empty value and one of the largest size.
    assert.deepEqual(opened(encrypt(material, keyId, 1, Buffer.alloc(0), {})), { ok: true, value: Buffer.alloc(0) });
    const large = randomBytes(4096);
    assert.deepEqual(opened(encrypt(material, keyId, 1, large, {})), { ok: true, value: large });
});

test('the same value encrypts differently every time', () => {
    const plaintext = Buffer.from('same');
    assert.notEqual(encrypt(material, keyId, 1, plaintext, {}), encrypt(material, keyId, 1, plaintext, {}));
});

test('a context is equal whatever order it is listed in, and nothing else is', () => {
    const ciphertext = encrypt(material, keyId, 1, Buffer.from('x'), { user: '42', site: 'a' });
    assert.ok(opened(ciphertext, material, { site: 'a', user: '42' }).ok);
    for (const context of [{}, { user: '42' }, { user: '42', site: 'b' }, { user: '42', site: 'a', extra: '' }, { User: '42', site: 'a' }]) {
        assert.deepEqual(opened(ciphertext, material, context), { ok: false, error: { kind: 'authentication-failed' } }, JSON.stringify(context));
    }
});

test('names and values cannot be shifted into each other', () => {
    // Without lengths, {ab: c} and {a: bc} would be the same bytes.
    assert.notDeepEqual(associatedData(keyId, { ab: 'c' }), associatedData(keyId, { a: 'bc' }));
    assert.notDeepEqual(associatedData(keyId, { a: 'b', c: 'd' }), associatedData(keyId, { a: 'bcd' }));
    assert.deepEqual(associatedData(keyId, { b: '2', a: '1' }), associatedData(keyId, { a: '1', b: '2' }));
    assert.notDeepEqual(associatedData(keyId, {}), associatedData(otherKeyId, {}));
});

test("another Key's material, another Key's id or a changed ciphertext does not decrypt", () => {
    const ciphertext = encrypt(material, keyId, 1, Buffer.from('x'), {});
    assert.deepEqual(opened(ciphertext, randomBytes(32)), { ok: false, error: { kind: 'authentication-failed' } });
    // The same material under another Key's id: the id is authenticated.
    assert.deepEqual(opened(ciphertext.replace(keyId, otherKeyId)), { ok: false, error: { kind: 'authentication-failed' } });
    const data = ciphertext.split('.')[3] ?? '';
    // The first character: the last one's low bits are padding, which a decoder ignores.
    const flipped = `${data.startsWith('A') ? 'B' : 'A'}${data.slice(1)}`;
    assert.deepEqual(opened(ciphertext.replace(data, flipped)), { ok: false, error: { kind: 'authentication-failed' } });
});

test('what is no ciphertext of this format is malformed', () => {
    const good = encrypt(material, keyId, 1, Buffer.from('x'), {});
    const [, , , data] = good.split('.');
    for (const bad of ['', 'x', `oupk2.${keyId}.1.${data}`, `oupk1.not-an-id.1.${data}`, `oupk1.${keyId}.0.${data}`, `oupk1.${keyId}.-1.${data}`, `oupk1.${keyId}.1.`, `oupk1.${keyId}.1.AAAA`, `oupk1.${keyId}.1.${data}.x`, `oupk1.${keyId}.1.a+b/`]) {
        assert.deepEqual(parseCiphertext(bad), { ok: false, error: { kind: 'malformed' } }, bad);
    }
});

test('a context has at most 16 entries and 1 KiB', () => {
    assert.equal(contextProblem({}), undefined);
    assert.equal(contextProblem(Object.fromEntries(Array.from({ length: 16 }, (_, n) => [`n${n}`, 'v']))), undefined);
    assert.match(contextProblem(Object.fromEntries(Array.from({ length: 17 }, (_, n) => [`n${n}`, 'v']))) ?? '', /at most 16 entries/);
    assert.equal(contextProblem({ a: 'x'.repeat(1023) }), undefined);
    assert.match(contextProblem({ a: 'x'.repeat(1024) }) ?? '', /at most 1024 bytes/);
    assert.match(contextProblem({ a: 'ä'.repeat(512) }) ?? '', /at most 1024 bytes/, 'counted in bytes, not characters');
});
