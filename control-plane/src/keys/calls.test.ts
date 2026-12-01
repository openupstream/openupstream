import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import type { RecordedCall } from './api.js';
import { contextHash, limitedCalls, listKeyCalls, purgeOldKeyCalls, recordKeyCall } from './calls.js';
import { type KeyCaller, createKey, keyForCall } from './store.js';

let db: TestDatabase;
const kek: KeyEncryptionKey = { id: 'kek-1', key: randomBytes(32) };

before(async () => {
    db = await createTestDatabase();
});

after(async () => {
    await db.close();
});

const digest = `sha256:${'c'.repeat(64)}`;
async function setup() {
    const account = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('Acme') returning id`);
    const project = await db.pool.query<{ id: string }>(`insert into projects (account_id, name) values ($1, $2) returning id`, [
        account.rows[0]?.id,
        `p-${randomBytes(4).toString('hex')}`,
    ]);
    const projectId = project.rows[0]?.id ?? '';
    const key = await createKey(db.pool, kek, projectId, 'main');
    assert.ok(key.ok);
    const service = await db.pool.query<{ id: string }>(
        `insert into services (project_id, name, image, image_digest, memory_mb, cpu_millicores, port) values ($1, 'api', 'ghcr.io/acme/x:v1', $2, 256, 250, 8080) returning id`,
        [projectId, digest],
    );
    const job = await db.pool.query<{ id: string }>(
        `insert into jobs (project_id, name, image, image_digest, memory_mb, cpu_millicores, timeout_seconds) values ($1, 'apply', 'ghcr.io/acme/x:v1', $2, 256, 250, 60) returning id`,
        [projectId, digest],
    );
    const api: KeyCaller = { projectId, holder: 'service', id: service.rows[0]?.id ?? '' };
    const apply: KeyCaller = { projectId, holder: 'job', id: job.rows[0]?.id ?? '' };
    return { projectId, keyId: key.value.id, api, apply };
}
const call = (caller: KeyCaller, keyId: string, over: Partial<RecordedCall> = {}): RecordedCall => ({
    caller,
    keyId,
    version: 1,
    operation: 'encrypt',
    outcome: 'ok',
    context: { user: '42' },
    calls: 1,
    ...over,
});

test("a call is recorded with who, what, how it ended and its context, under the caller's name then; listed newest first", async () => {
    const { projectId, keyId, api, apply } = await setup();
    await recordKeyCall(db.pool, call(api, keyId));
    await recordKeyCall(db.pool, call(apply, keyId, { operation: 'decrypt', outcome: 'cannot-decrypt', version: null, context: null }));
    const calls = await listKeyCalls(db.pool, projectId, keyId, 100);
    assert.ok(calls);
    assert.deepEqual(
        calls.map(({ id: _id, at: _at, holderId: _holderId, ...rest }) => rest),
        [
            { holder: 'job', holderName: 'apply', operation: 'decrypt', outcome: 'cannot-decrypt', version: null, calls: 1, context: null },
            { holder: 'service', holderName: 'api', operation: 'encrypt', outcome: 'ok', version: 1, calls: 1, context: { user: '42' } },
        ],
    );
    assert.equal(calls[1]?.holderId, api.id);
    assert.match(calls[0]?.at ?? '', /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);

    // The name stays once the Service is gone.
    await db.pool.query('delete from services where id = $1', [api.id]);
    assert.equal((await listKeyCalls(db.pool, projectId, keyId, 100))?.[1]?.holderName, 'api');
});

test('equal calls within a minute are one record with their number; another context, version, operation, outcome or caller is its own (decision 232)', async () => {
    const { projectId, keyId, api, apply } = await setup();
    const same = { context: { user: '42', tenant: 'a' } };
    for (const _ of [1, 2, 3]) {
        await recordKeyCall(db.pool, call(api, keyId, same));
    }
    // The order of a context's entries does not make it another one.
    await recordKeyCall(db.pool, call(api, keyId, { context: { tenant: 'a', user: '42' } }));
    await recordKeyCall(db.pool, call(api, keyId, { ...same, calls: 6 }));
    const others: Partial<RecordedCall>[] = [
        { context: { user: '43', tenant: 'a' } },
        { context: null },
        { ...same, version: 2 },
        { ...same, operation: 'decrypt' },
        { ...same, outcome: 'forbidden', version: null },
    ];
    for (const other of others) {
        await recordKeyCall(db.pool, call(api, keyId, other));
    }
    await recordKeyCall(db.pool, call(apply, keyId, same));
    const calls = (await listKeyCalls(db.pool, projectId, keyId, 100)) ?? [];
    const equal = calls.filter((entry) => entry.holderId === api.id && entry.operation === 'encrypt' && entry.outcome === 'ok' && entry.version === 1 && entry.context?.['user'] === '42');
    // One row, or two when the minute turned between the calls.
    assert.ok(equal.length <= 2, `${equal.length} rows`);
    assert.equal(equal.reduce((sum, entry) => sum + entry.calls, 0), 10);
    assert.ok(calls.length - equal.length >= others.length + 1, 'every other call has a record of its own');

    // A row of the release before (neither column set) is left alone and never joined.
    await db.pool.query(`insert into key_calls (key_id, key_version, holder, holder_id, operation, outcome) values ($1, 1, 'service', $2, 'encrypt', 'ok'), ($1, 1, 'service', $2, 'encrypt', 'ok')`, [keyId, api.id]);
    await recordKeyCall(db.pool, call(api, keyId, { context: null }));
    assert.equal((await db.pool.query('select 1 from key_calls where key_id = $1 and minute is null', [keyId])).rowCount, 2);
});

test('a context hash tells contexts apart whatever the order of their entries', () => {
    const hex = (context: Record<string, string> | null) => contextHash(context).toString('hex');
    assert.equal(hex(null), '');
    assert.equal(hex({ a: '1', b: '2' }).length, 64);
    assert.equal(hex({ a: '1', b: '2' }), hex({ b: '2', a: '1' }));
    assert.notEqual(hex({ a: '1', b: '2' }), hex({ a: '12', b: '' }));
    assert.notEqual(hex({}), hex(null));
    assert.notEqual(hex({ a: 'b' }), hex({ b: 'a' }));
});

test('a listing has a limit and continues before a call', async () => {
    const { projectId, keyId, api } = await setup();
    for (const user of ['1', '2', '3', '4', '5']) {
        await recordKeyCall(db.pool, call(api, keyId, { context: { user } }));
    }
    const users = (calls: Awaited<ReturnType<typeof listKeyCalls>>) => calls?.map((entry) => entry.context?.['user']);
    const first = await listKeyCalls(db.pool, projectId, keyId, 2);
    assert.deepEqual(users(first), ['5', '4']);
    assert.deepEqual(users(await listKeyCalls(db.pool, projectId, keyId, 2, first?.[1]?.id)), ['3', '2']);
    assert.deepEqual(users(await listKeyCalls(db.pool, projectId, keyId, 100_000)), ['5', '4', '3', '2', '1'], 'capped, not refused');
});

test("another Project's Key, or none: no listing", async () => {
    const { keyId } = await setup();
    const other = await setup();
    assert.equal(await listKeyCalls(db.pool, other.projectId, keyId, 10), undefined);
    assert.equal(await listKeyCalls(db.pool, other.projectId, '00000000-0000-4000-8000-00000000ffff', 10), undefined);
});

test('records older than 30 days are deleted, and all of a Key with it', async () => {
    const { projectId, keyId, api } = await setup();
    await recordKeyCall(db.pool, call(api, keyId, { context: { user: 'old' } }));
    await db.pool.query(`update key_calls set called_at = now() - interval '31 days' where key_id = $1`, [keyId]);
    await recordKeyCall(db.pool, call(api, keyId, { context: { user: 'recent' } }));
    await db.pool.query(`update key_calls set called_at = now() - interval '29 days' where key_id = $1 and context->>'user' = 'recent'`, [keyId]);
    for (const user of ['a', 'b', 'c', 'd']) {
        await recordKeyCall(db.pool, call(api, keyId, { context: { user } }));
    }
    await db.pool.query(`update key_calls set called_at = now() - interval '40 days' where key_id = $1 and context->>'user' in ('a', 'b', 'c', 'd')`, [keyId]);
    // In batches: two statements of two rows each take four of the five old rows, the next pass the rest.
    assert.equal(await purgeOldKeyCalls(db.pool, 2, 2), 4);
    assert.ok((await purgeOldKeyCalls(db.pool)) >= 1);
    assert.deepEqual((await listKeyCalls(db.pool, projectId, keyId, 10))?.map((entry) => entry.context?.['user']), ['recent']);
    await db.pool.query('delete from keys where id = $1', [keyId]);
    assert.equal((await db.pool.query('select 1 from key_calls where key_id = $1', [keyId])).rowCount, 0);
});

test('calls above the limit become one record per caller, Key and operation at each flush; a name that is no Key is dropped', async () => {
    const { projectId, keyId, api, apply } = await setup();
    const logs: Record<string, unknown>[] = [];
    const limited = limitedCalls({
        keyIdOf: async (caller, name) => (await keyForCall(db.pool, caller, name))?.id,
        record: (entry) => recordKeyCall(db.pool, entry),
        log: (entry) => logs.push(entry),
    });
    for (let n = 0; n < 4980; n++) {
        limited.note(api, 'main', 'decrypt');
    }
    limited.note(api, 'main', 'encrypt');
    limited.note(apply, 'main', 'decrypt');
    limited.note(api, 'no-such-key', 'decrypt');
    assert.deepEqual(await listKeyCalls(db.pool, projectId, keyId, 10), [], 'nothing is written per call');
    await limited.flush();
    const rows = await listKeyCalls(db.pool, projectId, keyId, 10);
    assert.deepEqual(
        rows?.map((row) => [row.holderName, row.operation, row.outcome, row.calls, row.version, row.context]).sort(),
        [
            ['api', 'decrypt', 'rate-limited', 4980, null, null],
            ['api', 'encrypt', 'rate-limited', 1, null, null],
            ['apply', 'decrypt', 'rate-limited', 1, null, null],
        ],
    );
    await limited.flush();
    assert.equal((await listKeyCalls(db.pool, projectId, keyId, 10))?.length, 3, 'a flush with nothing counted writes nothing');
    assert.deepEqual(logs, []);
});

test('a flush that cannot write logs the loss and does not reject', async () => {
    const { api } = await setup();
    const logs: Record<string, unknown>[] = [];
    const limited = limitedCalls({ keyIdOf: async () => 'k', record: async () => Promise.reject(new Error('database away')), log: (entry) => logs.push(entry) });
    limited.note(api, 'main', 'decrypt');
    await limited.flush();
    assert.deepEqual(logs, [{ msg: 'key api: cannot record rate-limited calls', calls: 1, error: 'database away' }]);
});
