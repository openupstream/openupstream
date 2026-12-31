import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MAIL_LIMITS } from '@openupstream/sdk';
import type { KeyCaller } from '../keys/store.js';
import { rateLimiter } from '../keys/limit.js';
import { err, ok } from '../result.js';
import { createMailApiServer } from './api.js';
import { mailBudget } from './budget.js';

const projectId = '11111111-1111-4111-8111-111111111111';
const id = '22222222-2222-4222-8222-222222222222';
const usernames: Record<string, string> = {
    good: `system:serviceaccount:project-${projectId}:svc-${id}`,
    busy: `system:serviceaccount:project-${projectId}:job-${id}`,
    operator: 'system:serviceaccount:openupstream-system:mail-sender',
};
const budget = mailBudget();
const sent: { caller: KeyCaller; body: unknown }[] = [];
let server: Server;
let off: Server;
const listen = async (one: Server) => {
    await new Promise<void>((resolve) => one.listen(0, '127.0.0.1', resolve));
    return one;
};
const authenticate = async (token: string) => {
    const username = usernames[token];
    return username === undefined ? err({ kind: 'unauthenticated' as const, reason: 'unknown' }) : ok({ username });
};
before(async () => {
    server = await listen(
        createMailApiServer({
            authenticate,
            budget,
            send: async (caller, body) => {
                sent.push({ caller, body });
                return { status: 202, body: { id: 'm1' } };
            },
            limits: { callers: rateLimiter({ perSecond: 0.001, burst: 4 }), refusals: rateLimiter({ perSecond: 1, burst: 10 }) },
        }),
    );
    off = await listen(createMailApiServer({ authenticate, budget }));
});
after(() => {
    server.close();
    off.close();
});
const post = (token: string | undefined, body: string, path = '/v1/messages', to = server) =>
    fetch(`http://127.0.0.1:${(to.address() as AddressInfo).port}${path}`, { method: 'POST', headers: token === undefined ? {} : { authorization: `Bearer ${token}` }, body });

test('a pod sends as the Service its token names; nobody else does', async () => {
    const answer = await post('good', '{"a":1}');
    assert.deepEqual([answer.status, await answer.json()], [202, { id: 'm1' }]);
    assert.deepEqual(sent, [{ caller: { projectId, holder: 'service', id }, body: { a: 1 } }]);
    const missing = await post(undefined, '{}');
    assert.equal(missing.status, 401);
    assert.match(await missing.text(), /OUP_MAIL_TOKEN_FILE/);
    assert.equal((await post('stolen', '{}')).status, 401);
    assert.equal((await post('operator', '{}')).status, 401);
    assert.equal((await post('good', '{}', '/v1/keys/main/encrypt')).status, 404);
    assert.equal((await post('good', '{}', '/v1/messages', off)).status, 404, 'an installation without Mail');
    assert.equal(sent.length, 1);
});

test('a body too large, no room for it, and too many calls are refused before anything is sent', async () => {
    const before = sent.length;
    assert.equal((await post('good', 'x'.repeat(MAIL_LIMITS.maxRequestBytes + 1))).status, 413);
    const release = budget.reserve(projectId, MAIL_LIMITS.maxRequestBytes);
    assert.equal((await post('good', 'x'.repeat(300 * 1024))).status, 503);
    release?.();
    assert.equal((await post('good', 'no json')).status, 400);
    assert.equal((await post('good', '{}')).status, 429, 'the fifth call');
    assert.ok(budget.reserve(projectId, MAIL_LIMITS.maxRequestBytes), 'all room was given back');
    assert.equal(sent.length, before);
});
