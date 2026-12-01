import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { warnOfExpiringTokens } from '../cleanup.js';
import type { Message } from '../mail.js';
import { err, ok } from '../result.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { rollAccountToken } from './tokens.js';

let db: TestDatabase;
let accountId: string;

before(async () => {
    db = await createTestDatabase();
    accountId = (await db.pool.query<{ id: string }>(`insert into accounts (name) values ('Wanda AG') returning id`)).rows[0]?.id as string;
    await db.pool.query(
        `insert into members (account_id, auth_subject, email, role) values
         ($1, 'wanda', 'wanda@wanda.test', 'owner'), ($1, 'otto', 'otto@wanda.test', 'owner'), ($1, 'dev', 'dev@wanda.test', 'developer')`,
        [accountId],
    );
});

after(async () => {
    await db.close();
});

/** A token expiring in `days`, its expiry set `setDaysAgo` days ago. */
const token = async (name: string, days: number, setDaysAgo: number) =>
    (
        await db.pool.query<{ id: string }>(
            `insert into account_tokens (account_id, name, role, expires_at, expiry_set_at)
             values ($1, $2, 'developer', now() + make_interval(days => $3), now() - make_interval(days => $4)) returning id`,
            [accountId, name, days, setDaysAgo],
        )
    ).rows[0]?.id as string;

const mailer = () => {
    const sent: { to: string; message: Message }[] = [];
    let failing = false;
    return {
        sent,
        fail: (value: boolean) => {
            failing = value;
        },
        sendMail: async (to: string, message: Message) => {
            if (failing) {
                return err('SES: throttled');
            }
            sent.push({ to, message });
            return ok(undefined);
        },
    };
};

test("each owner is warned once per expiry, 14 days ahead; short-lived tokens, developers and later passes get nothing (decision 214)", async () => {
    await token('ci', 10, 60);
    await token('later', 20, 60);
    await token('brief', 5, 1);
    const mail = mailer();
    const deps = { pool: db.pool, log: () => undefined, sendMail: mail.sendMail, platformDomain: 'console.example.test' };
    await warnOfExpiringTokens(deps);
    assert.deepEqual(mail.sent.map((each) => each.to).sort(), ['otto@wanda.test', 'wanda@wanda.test']);
    assert.match(mail.sent[0]?.message.subject ?? '', /^The Account token ci of Wanda AG expires on \d{4}-\d{2}-\d{2}$/);
    assert.match(mail.sent[0]?.message.text ?? '', /oup token roll ci --expires 90d/);
    assert.match(mail.sent[0]?.message.text ?? '', /console\.example\.test/);
    await warnOfExpiringTokens(deps);
    assert.equal(mail.sent.length, 2, 'once');
});

test('a warning whose e-mails all failed is sent by the next pass; a roll starts over; without a sender nothing is claimed', async () => {
    const id = await token('bi', 7, 30);
    const mail = mailer();
    const deps = { pool: db.pool, log: () => undefined, sendMail: mail.sendMail, platformDomain: 'console.example.test' };
    await warnOfExpiringTokens({ pool: db.pool, log: () => undefined });
    mail.fail(true);
    await warnOfExpiringTokens(deps);
    mail.fail(false);
    await warnOfExpiringTokens(deps);
    assert.deepEqual(mail.sent.filter((each) => each.message.subject.includes(' bi ')).length, 2, 'both owners, on the second try');
    // Rolled to 10 days: set now, so less than 14 days ahead, and no warning. To 100 days, and 97 days on (moved in the
    // rows), one more.
    assert.ok((await rollAccountToken(db.pool, accountId, id, new Date(Date.now() + 10 * 86_400_000))).ok);
    await warnOfExpiringTokens(deps);
    assert.equal(mail.sent.filter((each) => each.message.subject.includes(' bi ')).length, 2);
    assert.ok((await rollAccountToken(db.pool, accountId, id, new Date(Date.now() + 100 * 86_400_000))).ok);
    await db.pool.query(`update account_tokens set expires_at = now() + interval '3 days', expiry_set_at = now() - interval '97 days' where id = $1`, [id]);
    await warnOfExpiringTokens(deps);
    assert.equal(mail.sent.filter((each) => each.message.subject.includes(' bi ')).length, 4, 'the new expiry is warned about');
});
