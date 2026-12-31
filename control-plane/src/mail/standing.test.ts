/** The send limit, probation, the pause and what the platform alerts read. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MAIL_LIMITS, type MailLease, type MailOutcome } from '@openupstream/sdk';
import type { Message } from '../mail.js';
import { type Result, err, ok } from '../result.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { listMailEvents } from './events.js';
import { ensureDkimKeys } from './keys.js';
import { mailMetrics, readMailMetrics } from './metrics.js';
import { leaseDeliveries, messageTag, recordOutcomes } from './queue.js';
import { recordReturn } from './returns.js';
import { type SendReply, sendMessage } from './send.js';
import { changeMailAccount, listMailAccounts, mailAccountsPass, mailSending } from './standing.js';
import { createMailDomain, recordCheck } from './store.js';

const kek: KeyEncryptionKey = { id: 'kek-1', key: randomBytes(32) };
let db: TestDatabase;
let accountId = '';
let projectId = '';
let domain = '';
before(async () => {
    db = await createTestDatabase();
    await ensureDkimKeys(db.pool, kek);
});
after(async () => {
    await db.close();
});
const one = async (sql: string, values: unknown[] = []): Promise<string> => (await db.pool.query<{ id: string }>(sql, values)).rows[0]?.id as string;
async function newProject(): Promise<{ id: string; domain: string }> {
    const name = `p-${randomBytes(4).toString('hex')}`;
    const id = await one('insert into projects (account_id, name) values ($1, $2) returning id', [accountId, name]);
    const created = await createMailDomain(db.pool, 'mail.test', id, { domain: `${name}.example`, bounceLabel: 'bounce' });
    assert.ok(created.ok);
    await recordCheck(db.pool, created.value.id, { dkim1: 'found', dkim2: 'found', bounce: 'missing', dmarc: 'missing' });
    return { id, domain: `${name}.example` };
}
beforeEach(async () => {
    await db.pool.query('delete from projects');
    await db.pool.query('delete from accounts');
    await db.pool.query('delete from mail_senders');
    accountId = await one(`insert into accounts (name) values ('Acme') returning id`);
    await db.pool.query(`insert into members (account_id, auth_subject, email, role) values ($1, 'ada', 'ada@acme.example', 'owner'), ($1, 'dev', 'dev@acme.example', 'developer')`, [accountId]);
    ({ id: projectId, domain } = await newProject());
});

const send = (to: string[], over: Record<string, unknown> = {}): Promise<SendReply> =>
    sendMessage({ pool: db.pool, kek, hostDomain: 'mail.test' }, projectId, undefined, { from: `hi@${domain}`, to, subject: 'Hi', text: 'Hello', ...over });
const errorOf = (reply: SendReply): string => ('error' in reply.body ? reply.body.error : '');
const addresses = (count: number, name = 'u'): string[] => Array.from({ length: count }, (_, n) => `${name}${n}@a.example`);
const lease = (pool: 'main' | 'probation' = 'probation'): Promise<MailLease[]> => leaseDeliveries(db.pool, kek, { pool, limit: 100 });
const DELIVERED = { result: 'delivered', code: 250, response: 'ok' } as const;
const GONE = { result: 'bounced', code: 550, status: '5.1.1', response: 'no such user' } as const;
const report = (leases: readonly MailLease[], outcome: Omit<Extract<MailOutcome, { response: string }>, 'deliveryId' | 'leaseId'>) =>
    recordOutcomes(db.pool, leases.map(({ deliveryId, leaseId }) => ({ deliveryId, leaseId, ...outcome })));
/** Sends to so many, 50 to a Message, and reports all of it. */
async function sent(count: number, outcome: Parameters<typeof report>[1], name = 'u'): Promise<void> {
    for (let at = 0; at < count; at += 50) {
        assert.equal((await send(addresses(count, name).slice(at, at + 50))).status, 202);
        await report(await lease(), outcome);
    }
}
const paused = async () => (await mailSending(db.pool, accountId)).paused?.reason;
const counted = (what: string, count: number) =>
    db.pool.query(
        `insert into mail_account_hours (account_id, hour, what, count) values ($1, date_trunc('hour', now()) - interval '2 days', $2, $3)
         on conflict (account_id, hour, what) do update set count = excluded.count`,
        [accountId, what, count],
    );

test('a new Account sends to 200 recipients in 24 hours, those of a deleted Project included', async () => {
    assert.deepEqual(await mailSending(db.pool, accountId), { probation: true, sendLimit: 200, acceptedLast24h: 0, paused: null });
    await sent(150, DELIVERED);
    await db.pool.query('delete from projects where id = $1', [projectId]);
    ({ id: projectId, domain } = await newProject());
    // Two at once for the last places: one gets them.
    const replies = await Promise.all([send(addresses(40)), send(addresses(40, 'v'))]);
    assert.deepEqual(replies.map((reply) => reply.status).sort(), [202, 429]);
    assert.match(errorOf(replies.find((reply) => reply.status === 429) as SendReply), /at most 200 recipients in 24 hours while it is on probation, and has sent to 190; this Message has 40/);
    // Whole or not at all, and the rest of the limit is still there.
    assert.equal((await send(addresses(10, 'w'))).status, 202);
    assert.equal((await send(['x@a.example'])).status, 429);
    await db.pool.query(`update mail_account_hours set hour = hour - interval '24 hours'`);
    assert.equal((await send(['x@a.example'])).status, 429);
    await db.pool.query(`update mail_account_hours set hour = hour - interval '1 hour'`);
    assert.equal((await send(['x@a.example'])).status, 202);
});

test('a repeated idempotency key takes nothing from the limit and is answered when it is used up', async () => {
    const [first, again] = [await send(['a@a.example'], { idempotencyKey: 'k' }), await send(['a@a.example'], { idempotencyKey: 'k' })];
    assert.deepEqual(first, again);
    assert.equal((await mailSending(db.pool, accountId)).acceptedLast24h, 1);
    await changeMailAccount(db.pool, accountId, { sendLimit: 1 });
    assert.equal((await send(['b@a.example'])).status, 429);
    assert.deepEqual(await send(['a@a.example'], { idempotencyKey: 'k' }), first);
});

test('ten missing addresses pause an Account when they are 5 % of its week, fewer or a smaller share do not', async () => {
    await counted('delivered', 100);
    await sent(9, GONE);
    assert.equal(await paused(), undefined);
    await sent(1, GONE, 'v');
    assert.equal(await paused(), 'bounces');

    await changeMailAccount(db.pool, accountId, { paused: false });
    await counted('delivered', 1000);
    await sent(20, GONE, 'w');
    assert.equal(await paused(), undefined, '2 %');
    await sent(30, { ...GONE, status: '5.2.2', response: 'mailbox full' }, 'x');
    assert.equal(await paused(), undefined, 'a full mailbox is not a missing one');
});

test('three complaints of 0.1 % pause an Account, one per Message counted', async () => {
    const complain = (messageId: string, recipients: string[]) => recordReturn(db.pool, kek, { kind: 'complaint', message: messageTag(kek, messageId), recipients });
    const messages: string[] = [];
    for (const name of ['u', 'v', 'w']) {
        const reply = await send(addresses(3, name));
        assert.ok(reply.status === 202);
        messages.push(reply.body.id);
    }
    await report(await lease(), DELIVERED);
    // One recipient's word for all three of a Message.
    assert.equal(await complain(messages[0] as string, addresses(3, 'u')), true);
    assert.equal(await complain(messages[1] as string, ['v0@a.example']), true);
    assert.equal(await paused(), undefined);
    await counted('delivered', 5000);
    assert.equal(await complain(messages[2] as string, ['w0@a.example']), true);
    assert.equal(await paused(), undefined, '0.06 %');
    await counted('delivered', 1);
    const reply = await send(['y@a.example']);
    assert.ok(reply.status === 202);
    await report(await lease(), DELIVERED);
    await complain(reply.body.id, []);
    assert.equal(await paused(), 'complaints');
});

test('what is billed: the recipients accepted, not those refused or suppressed nor a repeated call, and it outlives the Project', async () => {
    const billed = async () =>
        (
            await db.pool.query(
                `select b.account_id = $1 and b.project_id = $2 and b.mail_domain_id = d.id as whose, b.recipients, b.size_bytes = m.size_bytes as size
                 from mail_message_accounts b left join mail_messages m on m.id = b.message_id left join mail_domains d on d.project_id = b.project_id where b.account_id = $1 order by b.recipients`,
                [accountId, projectId],
            )
        ).rows;
    await db.pool.query(`insert into mail_suppressions (project_id, address, reason) values ($1, 'u0@a.example', 'bounced')`, [projectId]);
    const once = { idempotencyKey: 'order-1' };
    assert.deepEqual([(await send(addresses(3), once)).status, (await send(addresses(3), once)).status, (await send(['u0@a.example'])).status], [202, 202, 422]);
    await changeMailAccount(db.pool, accountId, { sendLimit: 3 });
    assert.equal((await send(addresses(2, 'v'))).status, 429);
    assert.deepEqual(await billed(), [{ whose: true, recipients: 2, size: true }]);
    await report(await lease(), GONE);
    await db.pool.query('delete from projects where id = $1', [projectId]);
    assert.deepEqual((await billed()).map((row) => row.recipients), [2]);
});

test('complaints about the Messages of a deleted Project count too', async () => {
    const tags: string[] = [];
    for (const name of ['u', 'v', 'w']) {
        const reply = await send(addresses(2, name));
        assert.ok(reply.status === 202);
        tags.push(messageTag(kek, reply.body.id));
    }
    await report(await lease(), DELIVERED);
    // As deleting a Project does.
    await db.pool.query('delete from mail_messages where project_id = $1', [projectId]);
    const complain = (message: string) => recordReturn(db.pool, kek, { kind: 'complaint', message, recipients: [] });
    assert.deepEqual([await complain(tags[0] as string), await complain(tags[0] as string), await complain(tags[1] as string)], [true, false, true]);
    assert.equal(await paused(), undefined);
    assert.equal(await complain(tags[2] as string), true);
    assert.equal(await paused(), 'complaints');
});

test("a paused Account's Messages are refused, those queued wait, and go once it is lifted or end after 72 hours", async () => {
    assert.equal((await send(['a@a.example', 'b@a.example'])).status, 202);
    await changeMailAccount(db.pool, accountId, { paused: true });
    const refused = await send(['c@a.example']);
    assert.equal(refused.status, 403);
    assert.match(errorOf(refused), /sending is paused: the platform paused it/);
    assert.deepEqual(await lease(), []);
    await changeMailAccount(db.pool, accountId, { paused: false });
    const [first] = await leaseDeliveries(db.pool, kek, { pool: 'probation', limit: 1 });
    assert.ok(first);
    await report([first], DELIVERED);

    await changeMailAccount(db.pool, accountId, { paused: true });
    await db.pool.query(`update mail_deliveries set created_at = now() - interval '74 hours' where state = 'queued'`);
    assert.deepEqual(await lease(), []);
    const [last] = await listMailEvents(db.pool, projectId, { limit: 1 });
    assert.deepEqual([last?.type, last?.bounce, last?.response], ['bounced', 'expired', "held while the Account's sending was paused"]);
    assert.equal((await db.pool.query('select 1 from mail_messages where sealed is not null')).rowCount, 0);
});

test("lifting a pause starts the rates and the history anew, not the day's limit", async () => {
    await sent(10, GONE);
    assert.equal(await paused(), 'bounces');
    const lifted = await changeMailAccount(db.pool, accountId, { paused: false });
    assert.deepEqual([lifted?.paused, lifted?.week, lifted?.acceptedLast24h], [null, { delivered: 0, noAddress: 0, bounced: 0, complained: 0 }, 10]);
    await sent(1, GONE, 'v');
    assert.equal(await paused(), undefined);
    assert.equal(await changeMailAccount(db.pool, projectId, { paused: true }), undefined, 'no such Account');
});

const passWith = (sendMail?: (to: string, message: Message) => Promise<Result<void, string>>) => mailAccountsPass({ pool: db.pool, log: () => undefined, sendMail, platformDomain: 'cloud.test' });

test('probation ends after 14 days and 1,000 delivered, never while paused', async () => {
    await sent(1, DELIVERED);
    const now = async () => {
        await passWith();
        const [account] = await listMailAccounts(db.pool, accountId);
        return [account?.pool, account?.sendLimit];
    };
    await db.pool.query('update mail_accounts set delivered = 1000');
    assert.deepEqual(await now(), ['probation', 200]);
    await db.pool.query(`update mail_accounts set clean_since = now() - interval '14 days', delivered = 999`);
    assert.deepEqual(await now(), ['probation', 200]);
    await changeMailAccount(db.pool, accountId, { paused: true });
    await db.pool.query('update mail_accounts set delivered = 1000');
    assert.deepEqual(await now(), ['probation', 200]);
    await db.pool.query('update mail_accounts set paused_at = null, pause_reason = null');
    assert.deepEqual(await now(), ['main', MAIL_LIMITS.sendLimit]);
    assert.equal((await send(['m@a.example'])).status, 202);
    assert.equal((await lease('main')).length, 1);
    assert.equal((await changeMailAccount(db.pool, accountId, { sendLimit: 50_000 }))?.sendLimit, 50_000);
    assert.equal((await changeMailAccount(db.pool, accountId, { sendLimit: null, pool: 'probation' }))?.sendLimit, 200);
    assert.deepEqual(await now(), ['probation', 200], 'put there again, it stays');
});

test('owners are told once of a pause and of its end, again when nobody was reached', async () => {
    const mails: [string, string][] = [];
    const sendMail = async (to: string, message: Message) => (mails.push([to, message.subject]), ok(undefined));
    await sent(10, GONE);
    await passWith(async () => err('SES: down'));
    await passWith(sendMail);
    assert.deepEqual(mails, [], 'tried again in an hour');
    await db.pool.query('update mail_accounts set notice_at = now()');
    await passWith(sendMail);
    await passWith(sendMail);
    assert.deepEqual(mails, [['ada@acme.example', 'E-mail from Acme is paused']]);
    await changeMailAccount(db.pool, accountId, { paused: false });
    await passWith(sendMail);
    assert.deepEqual(mails.slice(1), [['ada@acme.example', 'Acme can send e-mail again']]);
    // Paused and lifted before anybody was told.
    await changeMailAccount(db.pool, accountId, { paused: true });
    await changeMailAccount(db.pool, accountId, { paused: false });
    await passWith(sendMail);
    assert.equal(mails.length, 2);
});

test('a destination that refuses every connection shows by what waits for it', async () => {
    assert.equal((await send(addresses(6))).status, 202);
    const [tried, ...others] = await lease();
    await report([tried as MailLease], { result: 'deferred', code: 421, response: 'not now' });
    await recordOutcomes(db.pool, others.map(({ deliveryId, leaseId }) => ({ deliveryId, leaseId, result: 'postponed', seconds: 60, refused: true })));
    await db.pool.query(`update mail_deliveries set created_at = now() - interval '61 minutes'`);
    const metrics = await readMailMetrics(db.pool);
    assert.deepEqual([metrics.destinations, metrics.waiting], [[], [{ pool: 'probation', destination: 'a.example', count: 6 }]]);
    assert.ok(mailMetrics(metrics).includes('openupstream_mail_destination_waiting{pool="probation",destination="a.example"} 6\n'));
});

test('the metrics say what waits, who refuses and names a blocklist, and which Account is paused', async () => {
    await sent(6, { result: 'bounced', code: 554, status: '5.7.1', response: 'blocked using zen.spamhaus.org' });
    await sent(2, DELIVERED, 'v');
    assert.equal((await send(['late@a.example'])).status, 202);
    await db.pool.query(`update mail_deliveries set next_attempt_at = now() - interval '20 minutes' where state = 'queued'`);
    const metrics = await readMailMetrics(db.pool);
    assert.deepEqual(metrics.destinations, [{ pool: 'probation', destination: 'a.example', delivered: 2, deferred: 0, refused: 6 }]);
    assert.deepEqual(metrics.blocklisted, [{ pool: 'main', count: 0 }, { pool: 'probation', count: 6 }]);
    assert.deepEqual(metrics.senders.map(({ pool }) => pool), ['probation']);
    const waited = metrics.due.find(({ pool }) => pool === 'probation');
    assert.ok(waited?.count === 1 && waited.waitedSeconds >= 1200 && waited.waitedSeconds < 1300);
    assert.deepEqual([metrics.paused, metrics.waiting], [[], []]);

    await sent(10, GONE, 'w');
    const text = mailMetrics(await readMailMetrics(db.pool));
    assert.ok(text.includes(`openupstream_mail_account_paused{account="${accountId}",reason="bounces"} 1\n`));
    assert.ok(text.includes('openupstream_mail_due{pool="probation"} 0\n'), "a paused Account's wait for us, not for a sender");
    assert.ok(text.includes('openupstream_mail_destination_deliveries{pool="probation",destination="a.example",result="refused"} 6\n'));
    assert.ok(text.endsWith('\n') && !text.includes('\n\n'));
    await changeMailAccount(db.pool, accountId, { paused: false });
    await changeMailAccount(db.pool, accountId, { paused: true });
    assert.deepEqual((await readMailMetrics(db.pool)).paused, [], 'an admin paused it, who knows');
});
