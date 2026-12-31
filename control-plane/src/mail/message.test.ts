import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { dkimVerifies } from '../testing/dkim.js';
import type { DkimSigningKey } from './keys.js';
import { type Message, buildMessage, parseAddress, parseMessage, recipientsOf } from './message.js';

const pair = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'der' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const key: DkimSigningKey = { selector: 'oup1', privateKey: pair.privateKey };
const publicKey = pair.publicKey.toString('base64');
const as = { id: '0b7c3f1e-2d4a-4c8b-9e6f-666666666661', tag: 'tag.mac', date: new Date('2026-12-31T10:00:00Z'), key };
const minimal = { from: 'shop@shop.example', to: 'ada@a.example', subject: 'Hi', text: 'Hello' };
const message = (over: Record<string, unknown> = {}): Message => {
    const parsed = parseMessage({ ...minimal, ...over });
    assert.ok(parsed.ok, JSON.stringify(parsed));
    return parsed.value;
};
const refused = (over: Record<string, unknown>): string => {
    const parsed = parseMessage({ ...minimal, ...over });
    assert.ok(!parsed.ok, `taken: ${JSON.stringify(over).slice(0, 80)}`);
    return parsed.error[0]?.path.join('.') ?? '';
};
const sent = async (over: Record<string, unknown> = {}) => (await buildMessage(message(over), as)).toString('latin1');

test('an address is bare or behind a name; its domain is lowercase ASCII', () => {
    assert.deepEqual(parseAddress('Ada@Example.COM'), { name: '', address: 'Ada@example.com' });
    assert.deepEqual(parseAddress(' Ada Lovelace <ada+x@example.com> '), { name: 'Ada Lovelace', address: 'ada+x@example.com' });
    assert.deepEqual(parseAddress('"Lovelace, \\"Ada\\"" <ada@example.com>'), { name: 'Lovelace, "Ada"', address: 'ada@example.com' });
    assert.deepEqual(parseAddress('info@bücher.example'), { name: '', address: 'info@xn--bcher-kva.example' });
    for (const other of [
        '', 'ada', 'ada@', '@example.com', 'ada@localhost', 'ada@[192.0.2.1]', 'ada@192.0.2.1', 'a b@example.com', '"a b"@example.com', 'ada@example.com, bob@example.com', '<ada@example.com',
        'ada@example.com\r\nBcc: x@example.com', 'Ada\n <ada@example.com>', '.ada@example.com', 'ädä@example.com', `${'a'.repeat(65)}@example.com`, 'a@b@example.com', 'ada@exa mple.com', '\ud800 <ada@example.com>',
    ]) {
        assert.equal(parseAddress(other), undefined, other);
    }
});

test('each recipient once, across to, cc and bcc', () => {
    const parsed = message({ to: ['ada@a.example', 'Ada <ada@A.example>'], cc: 'bob@b.example', bcc: ['ada@a.example', 'carl@c.example'] });
    assert.deepEqual(recipientsOf(parsed), ['ada@a.example', 'bob@b.example', 'carl@c.example']);
});

test('what cannot be sent is refused, with where', () => {
    const many = Array.from({ length: 49 }, (_, n) => `u${n}@a.example`);
    assert.ok(parseMessage({ ...minimal, to: many, cc: 'x@a.example' }).ok, '50 recipients');
    assert.equal(refused({ to: many, cc: ['x@a.example', 'y@a.example'] }), 'to');
    assert.equal(refused({ to: [] }), 'to');
    assert.equal(refused({ subject: 'Hi\r\nBcc: x@example.com' }), 'subject');
    assert.equal(refused({ text: undefined }), 'text');
    assert.equal(refused({ text: { path: '/etc/passwd' } }), 'text');
    assert.equal(refused({ html: { href: 'http://10.0.0.1/' } }), 'html');
    assert.equal(refused({ attachments: [{ filename: 'a', path: '/etc/passwd' }] }), 'attachments.0.content');
    assert.equal(refused({ attachments: [{ filename: 'a', content: 'not base64!' }] }), 'attachments.0.content');
    assert.equal(refused({ attachments: [{ filename: 'a\nb', content: 'aGk=' }] }), 'attachments.0.filename');
    assert.equal(refused({ attachments: [{ filename: 'a', content: 'aGk=', contentType: 'text/html\r\nX: y' }] }), 'attachments.0.contentType');
    for (const name of ['From', 'bcc', 'DKIM-Signature', 'Content-Type', 'Return-Path', 'X-Oup-Message', 'Sender']) {
        assert.equal(refused({ headers: { [name]: 'x' } }), `headers.${name}`);
    }
    assert.match(refused({ headers: { 'X-A': 'x\r\nBcc: y@example.com' } }), /^headers/);
    assert.match(refused({ headers: { 'X A': 'x' } }), /^headers/);
    assert.match(refused({ headers: { 'X-A': '1', 'x-a': '2' } }), /^headers/);
    refused({ unknown: 1 });
});

test('it is signed for the domain it is from, names nobody in bcc, and is broken by any change', async () => {
    const raw = await sent({ from: 'Büro <shop@shop.example>', cc: 'bob@b.example', bcc: 'secret@c.example', subject: 'Grüße ✓', html: '<p>Hällo</p>', headers: { 'In-Reply-To': '<x@y.example>', 'X-Order': '42' } });
    assert.match(raw, /^DKIM-Signature: v=1; a=rsa-sha256; c=relaxed\/relaxed; d=shop\.example;/);
    assert.match(raw, /\r\n s=oup1;| s=oup1;/);
    assert.match(raw, /\r\nMessage-ID: <0b7c3f1e-2d4a-4c8b-9e6f-666666666661@shop\.example>\r\n/);
    assert.match(raw, /\r\nX-Oup-Message: tag\.mac\r\n/);
    assert.match(raw, /\r\nX-Order: 42\r\n/);
    assert.match(raw, /\r\nDate: Thu, 31 Dec 2026 10:00:00 \+0000\r\n/);
    assert.ok(!raw.includes('secret@'));
    assert.ok(raw.split('\r\n').every((line) => line.length <= 998 && !line.includes('\n') && !line.includes('\r')), 'lines as SMTP takes them');
    assert.equal(/[^\x00-\x7f]/.test(raw), false, '7-bit, whatever a server on the way takes');
    const check = (changed: string) => dkimVerifies(Buffer.from(changed, 'latin1'), publicKey);
    assert.equal(check(raw), true);
    assert.equal(check(raw.replace('bob@b.example', 'bot@b.example')), false);
    assert.equal(check(raw.replace('\r\nX-Oup-Message: tag.mac', '\r\nX-Oup-Message: other')), false);
    assert.equal(check(`From: evil@evil.example\r\n${raw}`), false, 'a second From');
    assert.equal(check(`${raw}more\r\n`), false);
});

test('text, html, an image in it and a file: each where a mail program looks for it, the file as it was', async () => {
    const file = Buffer.from([0, 255, 10, 13, 46, 13, 10]);
    const raw = await sent({
        html: '<img src="cid:logo">',
        attachments: [
            { filename: 'Rechnung ü.pdf', content: file.toString('base64') },
            { filename: 'logo.png', content: 'aGk=', contentId: 'logo' },
        ],
    });
    assert.equal(dkimVerifies(Buffer.from(raw, 'latin1'), publicKey), true);
    for (const type of ['multipart/mixed', 'multipart/alternative', 'multipart/related', 'text/plain', 'text/html', 'application/pdf', 'image/png']) {
        assert.ok(raw.includes(`Content-Type: ${type}`), type);
    }
    assert.match(raw, /Content-I[dD]: <logo>/);
    assert.ok(raw.includes(file.toString('base64')));
});

test('a long text without line breaks becomes lines SMTP takes', async () => {
    const raw = await sent({ text: 'x'.repeat(5000), subject: 's'.repeat(900), headers: { 'X-Long': 'y'.repeat(900) } });
    assert.ok(raw.split('\r\n').every((line) => line.length <= 998));
    assert.equal(dkimVerifies(Buffer.from(raw, 'latin1'), publicKey), true);
});

test('a file that is a message by its name goes as bytes, with its long lines', async () => {
    const content = Buffer.from(`Subject: x\n\nGrüße ${'y'.repeat(5000)}\n`).toString('base64');
    for (const filename of ['mail.eml', 'page.MHT']) {
        const raw = await sent({ attachments: [{ filename, content }] });
        assert.ok(raw.split('\r\n').every((line) => line.length <= 998), filename);
        assert.ok(raw.replaceAll('\r\n', '').includes(content), filename);
    }
});
