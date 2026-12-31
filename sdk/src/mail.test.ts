import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mail } from './mail.js';

const env = { OUP_MAIL_URL: 'http://mail.test:8086', OUP_MAIL_TOKEN_FILE: '/var/run/secrets/openupstream/mail-token' };
const message = { from: 'shop@example.com', to: 'ada@example.net', subject: 'Hi', text: 'Hello' };

/** A mail API that answers from `answers` in turn and remembers what it was sent. */
const fake = (answers: (Response | Error)[]) => {
    const sent: { url: string; token: string | null; body: Record<string, unknown> }[] = [];
    const client = mail({
        env,
        retryDelayMs: 1,
        readToken: async (path) => `token from ${path}\n`,
        fetch: async (url, init) => {
            sent.push({ url: String(url), token: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
            const answer = answers.shift() ?? new Error('no answer left');
            if (answer instanceof Error) {
                throw answer;
            }
            return answer;
        },
    });
    return { client, sent };
};

test('a Message is sent with the token from the file, its attachments as base64', async () => {
    const { client, sent } = fake([Response.json({ id: 'm1' }, { status: 202 })]);
    const attachments = [
        { filename: 'a.bin', content: new Uint8Array([255, 0]) },
        { filename: 'b.txt', content: 'aGk=' },
    ];
    assert.deepEqual(await client.send({ ...message, idempotencyKey: 'order-1', attachments }), { ok: true, value: { id: 'm1' } });
    assert.deepEqual(sent, [
        {
            url: 'http://mail.test:8086/v1/messages',
            token: 'Bearer token from /var/run/secrets/openupstream/mail-token',
            body: { ...message, idempotencyKey: 'order-1', attachments: [{ filename: 'a.bin', content: '/wA=' }, { filename: 'b.txt', content: 'aGk=' }] },
        },
    ]);
});

test('an attempt that is repeated carries the same idempotency key, another Message another', async () => {
    const { client, sent } = fake([new Error('reset'), Response.json({ error: 'busy' }, { status: 503 }), Response.json({ id: 'm1' }, { status: 202 }), Response.json({ id: 'm2' }, { status: 202 })]);
    assert.ok((await client.send(message)).ok);
    assert.ok((await client.send(message)).ok);
    const used = sent.map((request) => request.body['idempotencyKey']);
    assert.equal(typeof used[0], 'string');
    assert.deepEqual([used[1], used[2]], [used[0], used[0]]);
    assert.notEqual(used[3], used[0]);
});

test('an idempotency key given as undefined is one that was not given', async () => {
    const { client, sent } = fake([Response.json({ id: 'm1' }, { status: 202 })]);
    // As a caller without exactOptionalPropertyTypes may.
    await client.send({ ...message, ...({ idempotencyKey: undefined } as object) });
    assert.equal(typeof sent[0]?.body['idempotencyKey'], 'string');
});

test('a refusal is returned at once, and without a grant nothing is called', async () => {
    const { client, sent } = fake([Response.json({ error: 'no grant' }, { status: 403 })]);
    assert.deepEqual(await client.send(message), { ok: false, error: { kind: 'status', status: 403, message: 'no grant' } });
    assert.equal(sent.length, 1);
    const none = await mail({ env: {} }).send(message);
    assert.equal(none.ok ? undefined : none.error.kind, 'no-identity');
});
