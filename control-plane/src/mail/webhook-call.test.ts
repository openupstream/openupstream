/** Webhook calls against a real HTTPS server on loopback. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import { type Server, createServer } from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MailEvent, MailWebhookCall } from '@openupstream/sdk';
import { callWebhook, webhookSignature } from './webhook-call.js';

const NOW = new Date('2026-12-31T12:00:00.500Z');
const SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
const event: MailEvent = {
    id: '42', at: '2026-12-31T11:59:59.000Z', messageId: '0b7c3f1e-2d4a-4c8b-9e6f-666666666661', type: 'bounced', from: 'hi@shop.example',
    recipient: 'ada@a.example', bounce: 'address', response: '550 5.1.1 nö', code: 550, status: '5.1.1', host: 'mx.a.example', encrypted: true,
};
const seen: { headers: IncomingHttpHeaders; body: string; path: string | undefined }[] = [];
let answer: (res: ServerResponse) => void = (res) => void res.writeHead(204).end();
let server: Server;
let ca = '';
let port = 0;
before(async () => {
    const directory = mkdtempSync(join(tmpdir(), 'webhook-'));
    const [key, cert] = [join(directory, 'key.pem'), join(directory, 'cert.pem')];
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=hook.test', '-addext', 'subjectAltName=DNS:hook.test', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    ca = readFileSync(cert, 'utf8');
    server = createServer({ key: readFileSync(key), cert: ca }, (req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            seen.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8'), path: req.url });
            answer(res);
        });
    });
    rmSync(directory, { recursive: true });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
});
after(() => {
    server.closeAllConnections();
    server.close();
});
beforeEach(() => {
    seen.splice(0);
    answer = (res) => void res.writeHead(204).end();
});

const toLoopback: LookupFunction = (_, options, done) => (options.all === true ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4));
const call = (over: { url?: string; secrets?: string[] } = {}, settings: Parameters<typeof callWebhook>[2] = { lookup: toLoopback, ca }) =>
    callWebhook({ projectId: 'p', url: `https://hook.test:${port}/mail?a=1`, secrets: [SECRET], event, ...over }, NOW, settings);

test('the call is a Standard Webhook with the event', async () => {
    assert.deepEqual(await call(), { ok: true, value: undefined });
    const [got] = seen;
    assert.ok(got !== undefined);
    assert.equal(got.path, '/mail?a=1');
    assert.deepEqual(JSON.parse(got.body), { type: 'mail.bounced', timestamp: event.at, data: event } satisfies MailWebhookCall);
    assert.deepEqual([got.headers['webhook-id'], got.headers['webhook-timestamp'], got.headers['content-type']], ['42', '1798718400', 'application/json']);
    const expected = createHmac('sha256', Buffer.alloc(32, 7)).update(`42.1798718400.${got.body}`).digest('base64');
    assert.equal(got.headers['webhook-signature'], `v1,${expected}`);
});

test("the signature is the one of the specification's example, one per secret", () => {
    // From the Standard Webhooks specification and its libraries' tests.
    const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
    const signature = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=';
    const signed = webhookSignature([secret], 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}');
    assert.equal(signed, signature);
    assert.equal(webhookSignature([secret, SECRET], 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}').split(' ')[0], signature);
});

test('anything but a 2xx is a failure, which says nothing of what the server wrote', async () => {
    answer = (res) => void res.writeHead(500).end('internal details');
    assert.deepEqual(await call(), { ok: false, error: 'it answered 500' });
    answer = (res) => void res.writeHead(302, { location: 'https://127.0.0.1/' }).end();
    assert.deepEqual(await call(), { ok: false, error: 'it answered 302, and redirects are not followed' });
    assert.equal(seen.length, 2);
    answer = () => undefined;
    assert.deepEqual(await call({}, { lookup: toLoopback, ca, timeoutMs: 200 }), { ok: false, error: 'no answer within 0.2 seconds' });
    const untrusted = await call({}, { lookup: toLoopback });
    assert.ok(!untrusted.ok && /certificate/i.test(untrusted.error));
});

test('no call reaches an address that is not public, however the URL names it', async () => {
    // Through the lookup the control plane uses: localhost resolves to loopback.
    for (const host of ['localhost', '127.0.0.1', '10.43.0.1', '169.254.169.254', '[::1]', '[::ffff:127.0.0.1]', '2130706433', '0x7f.1']) {
        const refused = await call({ url: `https://${host}:${port}/` }, { ca });
        assert.deepEqual(refused, { ok: false, error: 'its host is at an address that is not public' }, host);
    }
    assert.equal(seen.length, 0);
});

test('without a secret nothing is sent unsigned', async () => {
    assert.equal((await call({ secrets: [] })).ok, false);
    assert.equal(seen.length, 0);
});
