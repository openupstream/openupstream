import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MAIL_LIMITS } from '@openupstream/sdk';
import { listJobRows } from '../jobs/store.js';
import type { KeyCaller } from '../keys/store.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { listServiceRows } from '../services/store.js';
import { dkimVerifies } from '../testing/dkim.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { deleteMailGrant, putMailGrant } from './grants.js';
import { dkimPublicKeys, ensureDkimKeys } from './keys.js';
import { leaseDeliveries, leasedContent } from './queue.js';
import { type SendReply, messageTag, sendMessage } from './send.js';
import { createMailDomain, getMailDomain, recordCheck } from './store.js';

const kek: KeyEncryptionKey = { id: 'kek-1', key: randomBytes(32) };
const digest = `sha256:${'a'.repeat(64)}`;
let db: TestDatabase;
before(async () => {
    db = await createTestDatabase();
    await ensureDkimKeys(db.pool, kek);
});
after(async () => {
    await db.close();
});
beforeEach(async () => {
    await db.pool.query('delete from mail_messages');
});

const one = async (sql: string, values: unknown[]): Promise<string> => (await db.pool.query<{ id: string }>(sql, values)).rows[0]?.id as string;
async function createProject(): Promise<string> {
    const account = await one(`insert into accounts (name) values ('Acme') returning id`, []);
    return one('insert into projects (account_id, name) values ($1, $2) returning id', [account, `p-${randomBytes(4).toString('hex')}`]);
}
const createService = (projectId: string, name: string) =>
    one(`insert into services (project_id, name, image, image_digest, replicas, memory_mb, cpu_millicores, port) values ($1, $2, 'nginx:1', $3, 1, 256, 250, 8080) returning id`, [projectId, name, digest]);
const createJob = (projectId: string, name: string) =>
    one(`insert into jobs (project_id, name, image, image_digest, memory_mb, cpu_millicores, timeout_seconds) values ($1, $2, 'busybox:1', $3, 256, 250, 3600) returning id`, [projectId, name, digest]);
async function mailDomain(projectId: string, domain: string, verified = true, bounce: 'found' | 'missing' = 'missing'): Promise<string> {
    const created = await createMailDomain(db.pool, 'mail.test', projectId, { domain, bounceLabel: 'bounce' });
    assert.ok(created.ok);
    if (verified) {
        await recordCheck(db.pool, created.value.id, { dkim1: 'found', dkim2: 'found', bounce, dmarc: 'missing' });
    }
    return created.value.id;
}
const send = (projectId: string, over: Record<string, unknown> = {}, caller?: KeyCaller): Promise<SendReply> =>
    sendMessage({ pool: db.pool, kek, hostDomain: 'mail.test' }, projectId, caller, { from: 'Shop <hi@shop.example>', to: 'ada@a.example', subject: 'Hi', text: 'Hello', ...over });
const idOf = (reply: SendReply): string => {
    assert.ok(reply.status === 202, JSON.stringify(reply.body));
    return reply.body.id;
};
const errorOf = (reply: SendReply): string => ('error' in reply.body ? reply.body.error : '');

test('a Message is queued for each recipient, signed with the key that is published', async () => {
    const projectId = await createProject();
    await mailDomain(projectId, 'shop.example');
    const id = idOf(await send(projectId, { bcc: ['bob@b.example', 'ada@a.example'] }));
    const leases = await leaseDeliveries(db.pool, kek, { pool: 'probation', limit: 10 });
    assert.deepEqual(leases.map((lease) => [lease.messageId, lease.recipient]).sort(), [[id, 'ada@a.example'], [id, 'bob@b.example']]);
    assert.match(leases[0]?.envelopeFrom ?? '', /^b-[0-9a-f.-]+@bounce\.mail\.test$/);
    const content = await leasedContent(db.pool, kek, id);
    assert.ok(content.ok && content.value !== undefined);
    const [published] = (await dkimPublicKeys(db.pool)).filter((key) => key.selector === 'oup1');
    assert.equal(dkimVerifies(content.value, published?.publicKey ?? ''), true);
    assert.ok(content.value.toString('latin1').replace(/\r\n[ \t]+/g, ' ').includes(`X-Oup-Message: ${messageTag(kek, id)}\r\n`));
    const { rows } = await db.pool.query('select from_address, subject, size_bytes from mail_messages');
    assert.deepEqual(rows, [{ from_address: 'hi@shop.example', subject: 'Hi', size_bytes: content.value.length }]);
});

test("bounces come back at the customer's subdomain once its record is found", async () => {
    const projectId = await createProject();
    await mailDomain(projectId, 'aligned.example', true, 'found');
    idOf(await send(projectId, { from: 'hi@aligned.example' }));
    const [lease] = await leaseDeliveries(db.pool, kek, { pool: 'probation', limit: 1 });
    assert.match(lease?.envelopeFrom ?? '', /@bounce\.aligned\.example$/);
});

test("only from the Project's own verified Mail domains, the domain itself and nothing below it", async () => {
    const projectId = await createProject();
    await mailDomain(projectId, 'mine.example');
    await mailDomain(projectId, 'pending.example', false);
    const other = await createProject();
    for (const [project, from] of [
        [projectId, 'hi@other.example'],
        [projectId, 'hi@sub.mine.example'],
        [projectId, 'hi@pending.example'],
        [other, 'hi@mine.example'],
    ] as const) {
        assert.equal((await send(project, { from })).status, 403, from);
    }
    assert.match(errorOf(await send(projectId, { from: 'hi@pending.example' })), /not verified/);
    idOf(await send(projectId, { from: 'anyone@MINE.example' }));
    await db.pool.query('update projects set deleted_at = now() where id = $1', [projectId]);
    assert.equal((await send(projectId, { from: 'hi@mine.example' })).status, 404);
    assert.equal((await db.pool.query('select 1 from mail_messages')).rowCount, 1);
});

test('an invalid Message is refused with where, one too large by its size as sent', async () => {
    const projectId = await createProject();
    await mailDomain(projectId, 'large.example');
    const invalid = await send(projectId, { to: 'nobody' });
    assert.equal(invalid.status, 400);
    assert.match(errorOf(invalid), /^invalid request: to: an address/);
    assert.equal((await sendMessage({ pool: db.pool, kek, hostDomain: 'mail.test' }, projectId, undefined, undefined)).status, 400);
    const from = 'hi@large.example';
    const attachment = (bytes: number) => ({ attachments: [{ filename: 'a.bin', content: randomBytes(bytes).toString('base64') }] });
    assert.equal((await send(projectId, { from, ...attachment(MAIL_LIMITS.maxMessageBytes * 0.7) })).status, 202);
    assert.equal((await send(projectId, { from, ...attachment(MAIL_LIMITS.maxMessageBytes * 0.8) })).status, 413);
});

test('the same idempotency key answers the first Message, another Message under it is refused, and after a day it is free', async () => {
    const projectId = await createProject();
    await mailDomain(projectId, 'once.example');
    const again = (over: Record<string, unknown> = {}) => send(projectId, { from: 'hi@once.example', idempotencyKey: 'order-1', ...over });
    const replies = await Promise.all([again(), again(), again()]);
    const [id] = replies.map(idOf);
    assert.deepEqual(new Set(replies.map(idOf)), new Set([id]));
    assert.equal((await again({ subject: 'Other' })).status, 409);
    assert.notEqual(idOf(await again({ idempotencyKey: 'order-2' })), id);
    assert.equal((await db.pool.query('select 1 from mail_messages')).rowCount, 2);
    await db.pool.query("update mail_messages set created_at = now() - interval '25 hours'");
    assert.notEqual(idOf(await again({ subject: 'Other' })), id);
});

test('a Service or Job sends from the Mail domains it has a grant on, from the next call after it gets or loses one', async () => {
    const projectId = await createProject();
    const id = await mailDomain(projectId, 'granted.example');
    await mailDomain(projectId, 'second.example');
    const api = await createService(projectId, 'api');
    const job = await createJob(projectId, 'digest');
    const foreign = await createService(await createProject(), 'api');
    const as = (holder: 'service' | 'job', holderId: string, from = 'hi@granted.example') => send(projectId, { from }, { projectId, holder, id: holderId });
    const rows = async () => ({
        services: (await listServiceRows(db.pool, 'site-1', projectId)).map((row) => row.mailAccess),
        jobs: (await listJobRows(db.pool, 'site-1', projectId)).map((row) => row.mailAccess),
    });
    assert.deepEqual(await rows(), { services: [undefined], jobs: [undefined] });
    const without = await as('service', api);
    assert.equal(without.status, 403);
    assert.match(errorOf(without), /this Service has no grant on a Mail domain granted\.example/);

    assert.equal(await putMailGrant(db.pool, projectId, id, api), true);
    assert.equal(await putMailGrant(db.pool, projectId, id, api), true, 'repeated');
    assert.equal(await putMailGrant(db.pool, projectId, id, job), true);
    assert.equal(await putMailGrant(db.pool, projectId, id, foreign), false, "another Project's Service");
    assert.equal(await putMailGrant(db.pool, await createProject(), id, api), false, "another Project's Mail domain");
    assert.deepEqual(await rows(), { services: [true], jobs: [true] });
    assert.deepEqual((await getMailDomain(db.pool, 'mail.test', projectId, id))?.grants?.map((grant) => [grant.holder, grant.name]), [['service', 'api'], ['job', 'digest']]);
    idOf(await as('service', api));
    idOf(await as('job', job));
    assert.equal((await as('service', api, 'hi@second.example')).status, 403);

    assert.equal(await deleteMailGrant(db.pool, projectId, id, api), true);
    assert.equal(await deleteMailGrant(db.pool, projectId, id, api), false);
    assert.equal((await as('service', api)).status, 403);
    assert.deepEqual(await rows(), { services: [undefined], jobs: [true] });
});
