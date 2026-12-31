import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { MailLease, MailPool } from '@openupstream/sdk';
import { inTransaction } from '../db/transaction.js';
import { deleteProject } from '../projects/store.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { bounceAddress, enqueueMessage, leaseDeliveries, leasedContent, recordOutcomes } from './queue.js';

const kek: KeyEncryptionKey = { id: 'kek-1', key: randomBytes(32) };
/** No text: bytes that are no UTF-8 must come back as they went in. */
const CONTENT = Buffer.concat([Buffer.from('Subject: hi\r\n\r\n'), Buffer.from([0xff, 0x00, 0xfe])]);
let db: TestDatabase;
before(async () => {
    db = await createTestDatabase();
});
after(async () => {
    await db.close();
});
beforeEach(async () => {
    await db.pool.query('delete from mail_messages');
    await db.pool.query('delete from mail_senders');
});

interface Owner {
    readonly projectId: string;
    readonly accountId: string;
}
async function owner(): Promise<Owner> {
    const account = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('Acme') returning id`);
    const accountId = account.rows[0]?.id as string;
    const project = await db.pool.query<{ id: string }>('insert into projects (account_id, name) values ($1, $2) returning id', [accountId, `p-${randomBytes(4).toString('hex')}`]);
    return { projectId: project.rows[0]?.id as string, accountId };
}
const enqueue = async (from: Owner, recipients: readonly string[], pool: MailPool = 'main'): Promise<string> => {
    const queued = await inTransaction(
        db.pool,
        (client) => enqueueMessage(client, kek, { ...from, pool, mailDomainId: randomUUID(), bounceHost: 'bounce.mail.test', from: 'shop@shop.example', subject: 'Hi', recipients, content: CONTENT }),
        (result) => result.ok,
    );
    assert.ok(queued.ok);
    return queued.value;
};
const lease = (limit = 100, pool: MailPool = 'main') => leaseDeliveries(db.pool, kek, { pool, limit });
const one = async (): Promise<MailLease> => {
    const [first] = await lease(1);
    assert.ok(first);
    return first;
};
const delivery = async (id: string) =>
    (
        await db.pool.query<{ state: string; attempts: number; minutes: number; last_response: string | null; last_code: number | null }>(
            `select state, attempts, round(extract(epoch from next_attempt_at - now()) / 60)::int as minutes, last_response, last_code from mail_deliveries where id = $1`,
            [id],
        )
    ).rows[0];
const ready = () => db.pool.query("update mail_deliveries set next_attempt_at = now() where state = 'queued'");
const age = (hours: number) => db.pool.query('update mail_deliveries set created_at = now() - make_interval(secs => $1)', [hours * 3600]);

test('a Message is leased per recipient with its bytes as they were, which go with the last delivery', async () => {
    const id = await enqueue(await owner(), ['ada@a.example', 'bob@b.example']);
    assert.deepEqual(await leasedContent(db.pool, kek, id), { ok: true, value: undefined }, 'not leased yet');
    const leases = await lease();
    assert.deepEqual(leases.map((item) => [item.messageId, item.recipient, item.sizeBytes, item.attempt]).sort(), [
        [id, 'ada@a.example', CONTENT.length, 1],
        [id, 'bob@b.example', CONTENT.length, 1],
    ]);
    assert.deepEqual(await lease(), [], 'a leased one is not leased again');
    const stored = await db.pool.query<{ sealed: Buffer }>('select sealed from mail_messages where id = $1', [id]);
    assert.ok(!stored.rows[0]?.sealed.includes('Subject'));
    assert.deepEqual(await leasedContent(db.pool, kek, id), { ok: true, value: CONTENT });

    const [first, second] = leases as [MailLease, MailLease];
    await recordOutcomes(db.pool, [{ ...first, result: 'delivered', response: '250 ok', code: 250, encrypted: true }]);
    assert.deepEqual(await leasedContent(db.pool, kek, id), { ok: true, value: CONTENT });
    await recordOutcomes(db.pool, [{ ...second, result: 'bounced', response: '550 no\0body', code: 550 }]);
    assert.equal((await delivery(second.deliveryId))?.last_response, '550 nobody');
    const left = await db.pool.query<{ sealed: Buffer | null; subject: string }>('select sealed, subject from mail_messages where id = $1', [id]);
    assert.deepEqual(left.rows, [{ sealed: null, subject: 'Hi' }]);
});

test('the envelope sender names the delivery with a MAC and fits a local part', () => {
    const id = '0b7c3f1e-2d4a-4c8b-9e6f-666666666661';
    const [local = '', host] = bounceAddress(kek, id, 'bounce.mail.test').split('@');
    assert.match(local, new RegExp(`^b-${id}\\.[0-9a-f]{24}$`));
    assert.ok(local.length <= 64);
    assert.equal(host, 'bounce.mail.test');
    assert.notEqual(bounceAddress({ id: 'kek-2', key: randomBytes(32) }, id, 'bounce.mail.test'), `${local}@bounce.mail.test`);
});

test("one Account's backlog does not hold up another's", async () => {
    const [busy, quiet] = [await owner(), await owner()];
    await enqueue(busy, Array.from({ length: 30 }, (_, n) => `r${n}@a.example`));
    await enqueue(quiet, ['code@b.example']);
    const leases = await lease(2);
    assert.ok(leases.some((item) => item.recipient === 'code@b.example'));
    assert.equal((await lease(100)).length, 29);
});

test('a deferred delivery waits longer each time and is given up after 72 hours', async () => {
    await enqueue(await owner(), ['ada@a.example']);
    const waits: number[] = [];
    for (let attempt = 1; attempt <= 10; attempt += 1) {
        const leased = await one();
        assert.equal(leased.attempt, attempt);
        await recordOutcomes(db.pool, [{ ...leased, result: 'deferred', response: '451 later', code: 451 }]);
        waits.push((await delivery(leased.deliveryId))?.minutes ?? -1);
        await ready();
    }
    assert.deepEqual(waits, [1, 5, 10, 20, 40, 60, 120, 240, 240, 240]);

    await age(71);
    const late = await one();
    await recordOutcomes(db.pool, [{ ...late, result: 'deferred', response: '451 later' }]);
    assert.equal((await delivery(late.deliveryId))?.minutes, 60, 'the last attempt is at the end');
    await ready();
    await age(72.01);
    const last = await one();
    await recordOutcomes(db.pool, [{ ...last, result: 'deferred', response: '451 still later' }]);
    const ended = await delivery(last.deliveryId);
    assert.deepEqual([ended?.state, ended?.last_response], ['bounced', '451 still later']);
});

test('a lease that runs out is an attempt; its late result still counts, its late deferral does not', async () => {
    await enqueue(await owner(), ['ada@a.example', 'bob@a.example']);
    const [ada, bob] = (await lease()) as [MailLease, MailLease];
    assert.equal((await delivery(ada.deliveryId))?.minutes, 5);
    await ready();
    assert.equal((await lease()).length, 2);
    await recordOutcomes(db.pool, [
        { ...ada, result: 'delivered', response: '250 ok' },
        { ...bob, result: 'deferred', response: '451 later' },
    ]);
    assert.equal((await delivery(ada.deliveryId))?.state, 'delivered');
    assert.deepEqual([(await delivery(bob.deliveryId))?.attempts, (await delivery(bob.deliveryId))?.last_response], [2, null]);
    // A second report of an ended one changes nothing.
    await recordOutcomes(db.pool, [{ ...ada, result: 'bounced', response: '550 no' }]);
    assert.equal((await delivery(ada.deliveryId))?.state, 'delivered');
});

test('one that no sender ever reports on is given up too', async () => {
    const id = await enqueue(await owner(), ['ada@a.example']);
    const leased = await one();
    await ready();
    await age(74);
    assert.deepEqual(await lease(), []);
    assert.equal((await delivery(leased.deliveryId))?.state, 'bounced');
    assert.equal((await db.pool.query('select 1 from mail_messages where id = $1 and sealed is null', [id])).rowCount, 1);
});

test('one queued while no sender ran is still tried, however late', async () => {
    await enqueue(await owner(), ['ada@a.example']);
    await age(100);
    assert.equal((await one()).attempt, 1);
});

test('a postponed delivery costs no attempt, and gives up only when its destination refuses us', async () => {
    await enqueue(await owner(), ['ada@a.example']);
    await recordOutcomes(db.pool, [{ ...(await one()), result: 'postponed', seconds: 120, refused: false }]);
    const { rows } = await db.pool.query<{ id: string }>('select id from mail_deliveries');
    const id = rows[0]?.id as string;
    assert.deepEqual([(await delivery(id))?.attempts, (await delivery(id))?.minutes], [0, 2]);
    await ready();
    await age(73);
    await recordOutcomes(db.pool, [{ ...(await one()), result: 'postponed', seconds: 1, refused: false }]);
    assert.equal((await delivery(id))?.state, 'queued');
    await ready();
    await recordOutcomes(db.pool, [{ ...(await one()), result: 'postponed', seconds: 1, refused: true }]);
    assert.equal((await delivery(id))?.state, 'bounced');
});

test("a pool is sent by its own sender, and by the other's once that one is silent", async () => {
    const from = await owner();
    assert.deepEqual(await lease(1, 'probation'), []);
    await enqueue(from, ['new@a.example'], 'probation');
    await enqueue(from, ['old@a.example'], 'main');
    assert.deepEqual((await lease()).map((item) => item.recipient), ['old@a.example']);
    await db.pool.query("update mail_senders set asked_at = now() - interval '3 minutes' where pool = 'probation'");
    assert.deepEqual((await lease()).map((item) => item.recipient), ['new@a.example']);
});

test('two senders asking at once never lease the same delivery', async () => {
    const from = await owner();
    await enqueue(from, Array.from({ length: 50 }, (_, n) => `r${n}@a.example`));
    const leased = (await Promise.all(Array.from({ length: 6 }, () => lease(10)))).flat();
    assert.equal(leased.length, 50);
    assert.equal(new Set(leased.map((item) => item.deliveryId)).size, 50);
});

test('nothing of a deleted Project is sent', async () => {
    const from = await owner();
    await enqueue(from, ['ada@a.example']);
    assert.equal(await deleteProject(db.pool, [from.accountId], from.projectId), 'deleted');
    assert.deepEqual(await lease(), []);
});
