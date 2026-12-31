import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { type ListenClient, changeCounter, listenForChanges, pgListenClient } from './changes.js';

let db: TestDatabase;

before(async () => {
    db = await createTestDatabase();
});

after(async () => {
    await db.close();
});

test('a waiter is told of a change after the version it saw, at once for one before, else after its time or when stopped', async () => {
    const counter = changeCounter();
    const seen = counter.version();
    counter.bump();
    assert.equal(await counter.after(seen, 1_000), 'changed');
    const waiting = counter.after(counter.version(), 1_000);
    counter.bump();
    assert.equal(await waiting, 'changed');
    assert.equal(await counter.after(counter.version(), 20), 'timeout');
    const stop = new AbortController();
    const stopped = counter.after(counter.version(), 10_000, stop.signal);
    stop.abort();
    assert.equal(await stopped, 'timeout');
});

/** Resolves once `changes` is past `version`; fails the test after 5 s. */
const changedAfter = async (changes: ReturnType<typeof listenForChanges>, version: number) =>
    assert.equal(await changes.after(version, 5_000), 'changed');

test('a write to a table the operators read from is heard once it commits; a rolled back one is not', async () => {
    const stop = new AbortController();
    const changes = listenForChanges(pgListenClient(db.url), () => undefined, stop.signal);
    // Connecting counts as a change: what happened before was not heard.
    await changedAfter(changes, 0);
    const listening = changes.version();

    const client = await db.pool.connect();
    await client.query('begin');
    await client.query(`insert into accounts (name) values ('Acme')`);
    await client.query(`insert into projects (account_id, name) values ((select max(id::text)::uuid from accounts), $1)`, [`p-${randomBytes(4).toString('hex')}`]);
    assert.equal(await changes.after(listening, 200), 'timeout', 'not before the commit');
    await client.query('rollback');
    assert.equal(await changes.after(listening, 300), 'timeout', 'nothing for a rollback');
    client.release();

    const account = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('Acme') returning id`);
    assert.equal(await changes.after(listening, 300), 'timeout', 'accounts feed no operator rows');
    await db.pool.query(`insert into projects (account_id, name) values ($1, $2)`, [account.rows[0]?.id, `p-${randomBytes(4).toString('hex')}`]);
    await changedAfter(changes, listening);
    // A statement that writes no row, as a pass's conditional update often is: nothing to wake for.
    const quiet = changes.version();
    await db.pool.query(`update projects set name = name where false`);
    assert.equal(await changes.after(quiet, 300), 'timeout', 'nothing for no row written');
    stop.abort();
});

/** A fake connection: `connect` fails while `refuse` is set; `drop` ends it. */
class FakeClient extends EventEmitter implements ListenClient {
    constructor(private readonly refuse: boolean) {
        super();
    }
    async connect() {
        if (this.refuse) {
            throw new Error('connection refused');
        }
    }
    async query() {}
    async end() {}
}

test('a connection that fails or ends is made again, and counts as a change', async () => {
    const stop = new AbortController();
    const made: FakeClient[] = [];
    let refuse = true;
    const logs: Record<string, unknown>[] = [];
    const changes = listenForChanges(
        () => {
            const client = new FakeClient(refuse);
            made.push(client);
            return client;
        },
        (entry) => logs.push(entry),
        stop.signal,
        { firstRetryMs: 10 },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(changes.version(), 0, 'nothing while it cannot listen');
    assert.ok(logs.some((entry) => entry['msg'] === 'operator rows: cannot listen'));
    refuse = false;
    await changedAfter(changes, 0);
    const listening = changes.version();
    made.at(-1)?.emit('notification', { channel: 'operator_rows' });
    made.at(-1)?.emit('notification', { channel: 'another' });
    assert.equal(changes.version(), listening + 1);
    made.at(-1)?.emit('end');
    await changedAfter(changes, listening + 1);
    assert.ok(logs.some((entry) => entry['msg'] === 'operator rows: listening ended, connecting again'));
    stop.abort();
});

test("every table the Databases', Services', Jobs', Functions' and DNS zones' rows are read from notifies", async () => {
    const { rows } = await db.pool.query<{ table: string }>(
        `select c.relname as table from pg_trigger t join pg_class c on c.oid = t.tgrelid
         where t.tgfoid = 'notify_operator_rows'::regproc order by 1`,
    );
    assert.deepEqual(
        rows.map((row) => row.table),
        ['database_roles', 'databases', 'definition_roles', 'dns_records', 'dns_zone_removals', 'dns_zones', 'function_origins', 'functions', 'jobs', 'key_grants', 'mail_grants', 'postgres_servers', 'projects', 'services'],
    );
});
