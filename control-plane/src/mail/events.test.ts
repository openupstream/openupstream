/** Delivery events, the Suppression list, what comes back, and the webhook's queue. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { MailEvent, MailLease, MailOutcome, MailReturn } from '@openupstream/sdk';
import { inTransaction } from '../db/transaction.js';
import { type Result, err, ok } from '../result.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { deleteMailSuppression, listMailEvents, listMailSuppressions, purgeOldMail, suppressedAmong } from './events.js';
import { enqueueMessage, leaseDeliveries, leasedContent, messageTag, recordOutcomes } from './queue.js';
import { recordReturn } from './returns.js';
import { webhookCalls } from './webhook-call.js';
import { deleteMailWebhook, getMailWebhook, putMailWebhook, recordWebhookCall, rotateMailWebhookSecret, takeWebhookCalls } from './webhooks.js';

const kek: KeyEncryptionKey = { id: 'kek-1', key: randomBytes(32) };
let db: TestDatabase;
let projectId = '';
let accountId = '';
before(async () => {
    db = await createTestDatabase();
});
after(async () => {
    await db.close();
});
beforeEach(async () => {
    await db.pool.query('delete from mail_messages');
    accountId = (await db.pool.query<{ id: string }>(`insert into accounts (name) values ('Acme') returning id`)).rows[0]?.id as string;
    projectId = (await db.pool.query<{ id: string }>('insert into projects (account_id, name) values ($1, $2) returning id', [accountId, `p-${randomBytes(4).toString('hex')}`])).rows[0]?.id as string;
});

const enqueue = async (...recipients: string[]): Promise<string> => {
    const queued = await inTransaction(
        db.pool,
        (client) => enqueueMessage(client, kek, { projectId, accountId, pool: 'main', mailDomainId: randomUUID(), bounceHost: 'bounce.mail.test', from: 'hi@shop.example', subject: 'Hi', recipients, content: Buffer.from('x') }),
        (result) => result.ok,
    );
    assert.ok(queued.ok);
    return queued.value;
};
/** By recipient: they are leased in no order. */
const leaseAll = async () => (await leaseDeliveries(db.pool, kek, { pool: 'main', limit: 100 })).sort((a, b) => a.recipient.localeCompare(b.recipient));
const lease = async (): Promise<MailLease> => (await leaseAll())[0] as MailLease;
const report = (leased: MailLease, outcome: Omit<Extract<MailOutcome, { response: string }>, 'deliveryId' | 'leaseId'>) =>
    recordOutcomes(db.pool, [{ deliveryId: leased.deliveryId, leaseId: leased.leaseId, ...outcome }]);
const events = (query: Partial<Parameters<typeof listMailEvents>[2]> = {}): Promise<MailEvent[]> => listMailEvents(db.pool, projectId, { limit: 100, ...query });
const shown = async () => (await events()).map((event) => [event.type, event.recipient, event.bounce]).reverse();
const suppressed = async () => (await listMailSuppressions(db.pool, projectId, { limit: 10 })).map((entry) => [entry.address, entry.reason]);
const localOf = (leased: MailLease): string => leased.envelopeFrom.split('@')[0] as string;
const returned = (what: MailReturn) => recordReturn(db.pool, kek, what);

test('a delivery leaves an event for each thing that happened to it', async () => {
    const id = await enqueue('Ada@a.example');
    await report(await lease(), { result: 'deferred', response: '451 later', code: 451, host: 'mx.a.example', encrypted: true });
    await db.pool.query('update mail_deliveries set next_attempt_at = now()');
    const leased = await lease();
    await recordOutcomes(db.pool, [{ deliveryId: leased.deliveryId, leaseId: leased.leaseId, result: 'postponed', seconds: 0, refused: false }]);
    await report(await lease(), { result: 'delivered', response: '250 ok', code: 250, host: 'mx.a.example', encrypted: true });
    await report(leased, { result: 'delivered', response: '250 again', code: 250 });
    assert.deepEqual(await shown(), [['accepted', 'Ada@a.example', null], ['deferred', 'Ada@a.example', null], ['delivered', 'Ada@a.example', null]]);
    const [last, second] = await events();
    assert.ok(last !== undefined && second !== undefined);
    const { id: eventId, at, ...rest } = last;
    assert.match(at, /^\d{4}-/);
    assert.deepEqual(rest, { messageId: id, type: 'delivered', from: 'hi@shop.example', recipient: 'Ada@a.example', bounce: null, response: '250 ok', code: 250, status: null, host: 'mx.a.example', encrypted: true });
    assert.deepEqual((await events({ before: eventId, limit: 1 })).map((event) => event.id), [second.id]);
    assert.equal((await events({ recipient: 'ada@A.example', type: 'deferred' })).length, 1);
    assert.equal((await events({ messageId: randomUUID() })).length, 0);
});

test('only an address that does not exist is suppressed, until it is taken off', async () => {
    await enqueue('Gone@a.example', 'full@a.example', 'filter@a.example');
    const byName = new Map((await leaseAll()).map((item) => [item.recipient, item]));
    await report(byName.get('Gone@a.example') as MailLease, { result: 'bounced', response: '550 5.1.1 no such user', code: 550, status: '5.1.1' });
    await report(byName.get('full@a.example') as MailLease, { result: 'bounced', response: '552 5.2.2 full', code: 552, status: '5.2.2' });
    await report(byName.get('filter@a.example') as MailLease, { result: 'bounced', response: '554 5.7.1 content', code: 554, status: '5.7.1' });
    assert.deepEqual((await shown()).slice(3).map(([, , bounce]) => bounce), ['address', 'undeliverable', 'refused']);
    assert.deepEqual(await suppressed(), [['gone@a.example', 'bounced']]);
    assert.deepEqual(await suppressedAmong(db.pool, projectId, ['ok@a.example', 'GONE@a.example']), ['GONE@a.example']);
    assert.equal(await deleteMailSuppression(db.pool, projectId, 'Gone@A.example'), true);
    assert.equal(await deleteMailSuppression(db.pool, projectId, 'gone@a.example'), false);
    assert.deepEqual(await suppressed(), []);
});

test('one given up after 72 hours says so, whichever way it ends', async () => {
    const old = () => db.pool.query("update mail_deliveries set created_at = now() - interval '80 hours', next_attempt_at = now() where state = 'queued'");
    await enqueue('a@a.example');
    const deferred = await lease();
    await old();
    await report(deferred, { result: 'deferred', response: '550 5.1.1 odd', code: 451 });
    await enqueue('b@a.example');
    const refused = await lease();
    await old();
    await recordOutcomes(db.pool, [{ deliveryId: refused.deliveryId, leaseId: refused.leaseId, result: 'postponed', seconds: 1, refused: true }]);
    await enqueue('c@a.example');
    await lease();
    await old();
    await leaseAll();
    assert.deepEqual((await shown()).filter(([type]) => type !== 'accepted'), ['a', 'b', 'c'].map((name) => ['bounced', `${name}@a.example`, 'expired']));
    assert.deepEqual(await suppressed(), []);
});

test('a bounce notice ends its delivery once, and only with our MAC', async () => {
    const id = await enqueue('ada@a.example', 'bob@a.example');
    const [ada, bob] = (await leaseAll()) as [MailLease, MailLease];
    await report(ada, { result: 'delivered', response: '250 ok' });
    const notice = { kind: 'bounce', address: localOf(ada).toUpperCase(), status: '5.1.1', response: '550 no such user', host: 'mx.later.example' } as const;
    assert.equal(await returned({ ...notice, address: localOf(ada).replace(/.$/, (last) => (last === '0' ? '1' : '0')) }), false);
    assert.equal(await returned({ ...notice, address: 'b-nothing' }), false);
    assert.equal(await returned(notice), true);
    assert.equal(await returned(notice), false);
    assert.deepEqual(await suppressed(), [['ada@a.example', 'bounced']]);
    const [last] = await events();
    assert.deepEqual([last?.type, last?.bounce, last?.host], ['bounced', 'address', 'mx.later.example']);
    // One whose sender died before reporting: it is not sent again.
    assert.equal(await returned({ kind: 'bounce', address: localOf(bob), status: '4.4.7', response: 'expired' }), true);
    assert.deepEqual(await leasedContent(db.pool, kek, id), { ok: true, value: undefined });
    assert.deepEqual((await db.pool.query('select 1 from mail_messages where sealed is not null')).rowCount, 0);
});

test('a complaint is matched by envelope, by the address it names, or to the only recipient', async () => {
    const id = await enqueue('ada@a.example', 'bob@a.example');
    const [ada] = (await leaseAll()) as [MailLease];
    const complaint = { kind: 'complaint', recipients: [] as string[] } as const;
    assert.equal(await returned({ ...complaint, recipients: ['ada@a.example'] }), false, 'nothing of ours in it');
    assert.equal(await returned({ ...complaint, message: `${id}.${'0'.repeat(24)}`, recipients: ['ada@a.example'] }), false);
    assert.equal(await returned({ ...complaint, address: localOf(ada) }), true);
    assert.equal(await returned({ ...complaint, message: messageTag(kek, id), recipients: ['ADA@a.example'] }), false, 'once');
    assert.equal(await returned({ ...complaint, message: messageTag(kek, id) }), true);
    assert.equal(await returned({ ...complaint, message: messageTag(kek, id), recipients: ['hidden@a.example'] }), false, 'hidden ones count once');
    assert.deepEqual(await suppressed(), [['ada@a.example', 'complained']]);
    const single = await enqueue('eve@a.example');
    assert.equal(await returned({ ...complaint, message: messageTag(kek, single) }), true);
    assert.deepEqual((await shown()).filter(([type]) => type === 'complained'), [['complained', 'ada@a.example', null], ['complained', null, null], ['complained', 'eve@a.example', null]]);
});

test('events go after 30 days, and then the Message with its recipients, but none that is queued', async () => {
    const [old, queued, fresh] = [await enqueue('ada@a.example'), await enqueue('bob@a.example'), await enqueue('eve@a.example')];
    await db.pool.query("update mail_events set happened_at = now() - interval '31 days' where message_id <> $1", [fresh]);
    await db.pool.query("update mail_messages set created_at = now() - interval '31 days'");
    await db.pool.query("update mail_deliveries set state = 'delivered', ended_at = now() where message_id <> $1", [queued]);
    assert.deepEqual(await purgeOldMail(db.pool, 1, 5), { events: 2, messages: 1 });
    const left = await db.pool.query<{ id: string }>('select id from mail_messages');
    assert.deepEqual(new Set(left.rows.map((row) => row.id)), new Set([queued, fresh]));
    assert.ok(!left.rows.some((row) => row.id === old));
});

// The webhook

const webhook = async (url = 'https://shop.example/hooks'): Promise<string> => {
    const put = await putMailWebhook(db.pool, kek, projectId, url);
    assert.ok(put.ok && put.value?.secret !== undefined);
    return put.value.secret;
};
const take = () => takeWebhookCalls(db.pool, kek, 50);
const end = async (calls: Awaited<ReturnType<typeof take>>, result: Result<void, string>) => {
    for (const call of calls) {
        await recordWebhookCall(db.pool, call, result);
    }
};
const FAILED = err('it answered 503');
const state = async () => {
    const { rows } = await db.pool.query<{ failures: number; seconds: number }>('select failures, round(extract(epoch from next_call_at - now()))::int as seconds from mail_webhooks where project_id = $1', [projectId]);
    return rows[0];
};
const due = () => db.pool.query('update mail_webhooks set next_call_at = now()');
const recipientsOf = (calls: Awaited<ReturnType<typeof take>>) => calls.map((call) => call.event.recipient);

test('a webhook gets the events after it was set, each until it is taken', async () => {
    await enqueue('before@a.example');
    const secret = await webhook();
    await enqueue('ada@a.example');
    const calls = await take();
    assert.deepEqual(calls.map((call) => [call.url, call.secrets, call.event.recipient, call.event.type]), [['https://shop.example/hooks', [secret], 'ada@a.example', 'accepted']]);
    assert.deepEqual(await take(), [], 'on its way');
    await db.pool.query("update mail_webhook_events set leased_until = now() - interval '1 second'");
    assert.equal((await take()).length, 1, 'again after its call was lost');
    await end(calls, ok(undefined));
    const now = await getMailWebhook(db.pool, projectId);
    assert.deepEqual([now?.waiting, now?.failingSince, now?.lastSuccessAt !== null, now?.secret], [0, null, true, undefined]);
    assert.equal((await events()).length, 2, 'the log keeps them');
});

test('one that is offline is tested by one call at a time, longer and longer, and gets everything once it is back', async () => {
    await webhook();
    await enqueue(...Array.from({ length: 10 }, (_, n) => `r${n}@a.example`));
    const first = await take();
    assert.equal(first.length, 4);
    await end(first, FAILED);
    assert.deepEqual(await state(), { failures: 1, seconds: 5 }, 'four that fail together are one failure');
    assert.deepEqual(await take(), []);
    const waits: number[] = [];
    const tested: (string | null)[] = [];
    for (let test = 0; test < 6; test += 1) {
        await due();
        const calls = await take();
        assert.equal(calls.length, 1);
        assert.deepEqual(await take(), [], 'one at a time');
        tested.push(...recipientsOf(calls));
        await end(calls, FAILED);
        waits.push((await state())?.seconds ?? -1);
    }
    assert.deepEqual(waits, [60, 300, 1800, 3600, 3600, 3600]);
    assert.equal(new Set(tested).size, 6, 'another event each time');
    const failing = await getMailWebhook(db.pool, projectId);
    assert.deepEqual([failing?.waiting, failing?.lastError, failing?.failingSince !== null], [10, 'it answered 503', true]);
    await due();
    await end(await take(), ok(undefined));
    assert.equal((await take()).length, 4, 'at once again');
});

test('an event that fails while others are taken is retried by itself and given up after 8 times', async () => {
    await webhook();
    await enqueue('bad@a.example');
    await end(await take(), FAILED);
    await enqueue('good@a.example');
    await due();
    const test = await take();
    assert.deepEqual(recipientsOf(test), ['good@a.example']);
    await end(test, ok(undefined));
    for (let refusal = 1; refusal <= 8; refusal += 1) {
        await db.pool.query('update mail_webhook_events set next_attempt_at = now()');
        const calls = await take();
        assert.deepEqual(recipientsOf(calls), ['bad@a.example'], `refusal ${refusal}`);
        await end(calls, FAILED);
        assert.equal((await state())?.failures, 0, 'the others are not held up');
        // Others are taken in between.
        await db.pool.query('update mail_webhooks set last_success_at = clock_timestamp()');
    }
    assert.equal((await getMailWebhook(db.pool, projectId))?.waiting, 0);
});

test('an event waits three days at most', async () => {
    await webhook();
    await enqueue('ada@a.example');
    await db.pool.query("update mail_webhook_events set created_at = now() - interval '73 hours'");
    assert.deepEqual(await take(), []);
    assert.equal((await getMailWebhook(db.pool, projectId))?.waiting, 0);
});

test('a new secret signs beside the old one for a day; a new URL is tried at once', async () => {
    const before = await webhook();
    const rotated = await rotateMailWebhookSecret(db.pool, kek, projectId);
    assert.ok(rotated.ok && rotated.value?.secret !== undefined);
    await enqueue('ada@a.example');
    const calls = await take();
    assert.deepEqual(calls[0]?.secrets, [rotated.value.secret, before]);
    const moved = await putMailWebhook(db.pool, kek, projectId, 'https://new.example/');
    assert.ok(moved.ok && moved.value?.secret === undefined);
    await end(calls, FAILED);
    assert.equal((await state())?.failures, 0, 'a failure of the old URL says nothing of the new one');
    await db.pool.query("update mail_webhooks set old_secret_until = now() - interval '1 second' where old_secret is not null");
    assert.deepEqual((await take()).map((call) => [call.url, call.secrets]), [['https://new.example/', [rotated.value.secret]]]);
    assert.equal(await deleteMailWebhook(db.pool, projectId), true);
    assert.equal(await getMailWebhook(db.pool, projectId), undefined);
    assert.deepEqual(await take(), []);
});

test('a pass makes the calls that are due and records them; settled waits for those under way', async () => {
    await webhook();
    await enqueue('a@a.example', 'b@a.example');
    const called: string[] = [];
    let answer = (): void => undefined;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const calls = webhookCalls({
        pool: db.pool,
        kek,
        log: () => undefined,
        call: async (call) => {
            called.push(call.event.recipient ?? '');
            await answered;
            return ok(undefined);
        },
    });
    await calls.pass();
    await calls.pass();
    assert.deepEqual(called.sort(), ['a@a.example', 'b@a.example'], 'each once, though the calls are under way');
    answer();
    await calls.settled();
    const found = await getMailWebhook(db.pool, projectId);
    assert.deepEqual([found?.waiting, found?.failingSince, typeof found?.lastSuccessAt], [0, null, 'string']);
});

test('a forged report takes nothing of the Database', async () => {
    const closed = { connect: () => assert.fail('connected'), query: () => assert.fail('asked') } as unknown as typeof db.pool;
    const forged = `${randomUUID()}.${'0'.repeat(24)}`;
    assert.equal(await recordReturn(closed, kek, { kind: 'bounce', address: `b-${forged}`, response: '550 gone' }), false);
    assert.equal(await recordReturn(closed, kek, { kind: 'complaint', address: `b-${forged}`, message: forged, recipients: ['ada@a.example'] }), false);
});
