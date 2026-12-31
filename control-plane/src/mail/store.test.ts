import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { MAIL_LIMITS } from '@openupstream/sdk';
import { err, ok } from '../result.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { deleteProject } from '../projects/store.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { mailDomainsPass } from './check.js';
import { dkimPublicKeys, dkimSigningKey, ensureDkimKeys } from './keys.js';
import { type FoundStates, createMailDomain, dueMailDomains, getMailDomain, postponeCheck, recordCheck } from './store.js';

const HOST = 'mail.test';
let db: TestDatabase;
before(async () => {
    db = await createTestDatabase();
});
after(async () => {
    await db.close();
});

async function createProject(): Promise<{ id: string; accountId: string }> {
    const account = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('Acme') returning id`);
    const accountId = account.rows[0]?.id as string;
    const project = await db.pool.query<{ id: string }>('insert into projects (account_id, name) values ($1, $2) returning id', [accountId, `p-${randomBytes(4).toString('hex')}`]);
    return { id: project.rows[0]?.id as string, accountId };
}

const claimed = async (projectId: string, domain: string) => {
    const created = await createMailDomain(db.pool, HOST, projectId, { domain, bounceLabel: 'bounce' });
    assert.ok(created.ok);
    return created.value;
};
const FOUND: FoundStates = { dkim1: 'found', dkim2: 'found', bounce: 'missing', dmarc: 'missing' };
const GONE: FoundStates = { dkim1: 'missing', dkim2: 'found', bounce: undefined, dmarc: undefined };
const verification = async (projectId: string, id: string) => (await getMailDomain(db.pool, HOST, projectId, id))?.verification;
/** Seconds until the next check. */
const nextCheck = async (id: string): Promise<number> => {
    const { rows } = await db.pool.query<{ seconds: string }>('select extract(epoch from next_check_at - now()) as seconds from mail_domains where id = $1', [id]);
    return Math.round(Number(rows[0]?.seconds) / 60) * 60;
};

test('verified once both DKIM records are found, then checked hourly', async () => {
    const project = await createProject();
    const mail = await claimed(project.id, 'verify.example');
    assert.deepEqual(mail.verification, { state: 'pending', lostAt: null });
    assert.equal(mail.checkedAt, null);
    assert.equal(await recordCheck(db.pool, mail.id, GONE), 'unchanged');
    assert.equal(await nextCheck(mail.id), 300);
    assert.equal(await recordCheck(db.pool, mail.id, FOUND), 'verified');
    assert.equal(await recordCheck(db.pool, mail.id, FOUND), 'unchanged');
    assert.equal((await verification(project.id, mail.id))?.state, 'verified');
    assert.equal(await nextCheck(mail.id), 3600);
});

test('a pending one is checked less often after three days', async () => {
    const project = await createProject();
    const mail = await claimed(project.id, 'old.example');
    await db.pool.query("update mail_domains set created_at = now() - interval '4 days' where id = $1", [mail.id]);
    await recordCheck(db.pool, mail.id, GONE);
    assert.equal(await nextCheck(mail.id), 6 * 3600);
});

test('a verified one keeps the grace period without its records, and gets them back or is lost', async () => {
    const project = await createProject();
    const mail = await claimed(project.id, 'grace.example');
    await recordCheck(db.pool, mail.id, FOUND);
    assert.equal(await recordCheck(db.pool, mail.id, GONE), 'unchanged');
    const failing = await verification(project.id, mail.id);
    assert.ok(failing?.state === 'verified' && failing.failingSince !== null);
    assert.equal(await nextCheck(mail.id), 600);

    assert.equal(await recordCheck(db.pool, mail.id, FOUND), 'unchanged');
    const back = await verification(project.id, mail.id);
    assert.ok(back?.state === 'verified' && back.failingSince === null);

    await recordCheck(db.pool, mail.id, GONE);
    const age = (hours: number) => db.pool.query('update mail_domains set failing_since = now() - make_interval(hours => $2) where id = $1', [mail.id, hours]);
    await age(MAIL_LIMITS.graceHours - 1);
    assert.equal(await recordCheck(db.pool, mail.id, GONE), 'unchanged');
    await age(MAIL_LIMITS.graceHours + 1);
    assert.equal(await recordCheck(db.pool, mail.id, GONE), 'lost');
    const lost = await verification(project.id, mail.id);
    assert.ok(lost?.state === 'pending' && lost.lostAt !== null);
    assert.equal(await nextCheck(mail.id), 300);
});

test('the claim that DNS names takes the domain from the one verified before', async () => {
    const [first, second] = [await createProject(), await createProject()];
    const old = await claimed(first.id, 'moved.example');
    await recordCheck(db.pool, old.id, FOUND);
    const mine = await claimed(second.id, 'moved.example');
    assert.equal(await recordCheck(db.pool, mine.id, FOUND), 'verified');
    assert.equal((await verification(first.id, old.id))?.state, 'pending');
    assert.equal((await verification(second.id, mine.id))?.state, 'verified');
});

test('two checks of one domain at the same time leave one verified', async () => {
    const [first, second] = [await createProject(), await createProject()];
    const claims = [await claimed(first.id, 'race.example'), await claimed(second.id, 'race.example')];
    await Promise.all(claims.map((claim) => recordCheck(db.pool, claim.id, FOUND)));
    const { rows } = await db.pool.query("select 1 from mail_domains where domain = 'race.example' and verified_at is not null");
    assert.equal(rows.length, 1);
});

test('claims are limited, unique in a Project, refused with a Hold, and go with the Project', async () => {
    const project = await createProject();
    const create = (domain: string) => createMailDomain(db.pool, HOST, project.id, { domain, bounceLabel: 'bounce' });
    const mail = await claimed(project.id, 'a.example');
    assert.deepEqual(await create('a.example'), { ok: false, error: { kind: 'claimed' } });
    for (let n = 1; n < MAIL_LIMITS.maxDomainsPerProject; n += 1) {
        await claimed(project.id, `n${n}.example`);
    }
    assert.deepEqual(await create('b.example'), { ok: false, error: { kind: 'too-many', limit: MAIL_LIMITS.maxDomainsPerProject } });
    await db.pool.query('delete from mail_domains where project_id = $1 and id <> $2', [project.id, mail.id]);
    await db.pool.query("insert into account_holds (account_id, reason) values ($1, 'payment-method')", [project.accountId]);
    assert.deepEqual(await create('b.example'), { ok: false, error: { kind: 'held' } });
    assert.equal(await deleteProject(db.pool, [project.accountId], project.id), 'deleted');
    assert.equal(await recordCheck(db.pool, mail.id, FOUND), 'gone');
});

test('the pass checks what is due; a failed lookup changes nothing but the next check', async () => {
    await db.pool.query('delete from mail_domains');
    const project = await createProject();
    const [good, down, later] = [await claimed(project.id, 'good.example'), await claimed(project.id, 'down.example'), await claimed(project.id, 'later.example')];
    await recordCheck(db.pool, down.id, FOUND);
    await db.pool.query('update mail_domains set next_check_at = now() where id = any($1)', [[good.id, down.id]]);
    const dns = {
        cname: async (name: string) => (name.endsWith('down.example') ? err('ETIMEOUT') : ok(name.startsWith('oup') ? [`${good.id}.${name.slice(0, 4)}.dkim.${HOST}`] : [])),
        txt: async () => ok([]),
    };
    await mailDomainsPass({ pool: db.pool, dns, hostDomain: HOST, log: () => undefined });
    assert.equal((await verification(project.id, good.id))?.state, 'verified');
    const kept = await verification(project.id, down.id);
    assert.ok(kept?.state === 'verified' && kept.failingSince === null);
    assert.equal(await nextCheck(down.id), 600);
    assert.equal((await getMailDomain(db.pool, HOST, project.id, later.id))?.checkedAt, null);
    assert.deepEqual(await dueMailDomains(db.pool, 10), []);
    await postponeCheck(db.pool, later.id);
    assert.equal(await nextCheck(later.id), 600);
});

test('the DKIM keys are made once, sealed, and one of them signs', async () => {
    const kek: KeyEncryptionKey = { id: 'kek-1', key: randomBytes(32) };
    assert.deepEqual(await dkimSigningKey(db.pool, kek), { ok: false, error: { kind: 'no-key' } });
    // Both replicas start at once.
    const made = await Promise.all([ensureDkimKeys(db.pool, kek), ensureDkimKeys(db.pool, kek)]);
    assert.deepEqual(made.flat().sort(), ['oup1', 'oup2']);
    assert.deepEqual(await ensureDkimKeys(db.pool, kek), []);
    const keys = await dkimPublicKeys(db.pool);
    assert.deepEqual(keys.map((key) => key.selector), ['oup1', 'oup2']);
    const signing = await dkimSigningKey(db.pool, kek);
    assert.ok(signing.ok);
    assert.equal(signing.value.selector, 'oup1');
    const derived = createPublicKey(createPrivateKey(signing.value.privateKey)).export({ type: 'spki', format: 'der' }).toString('base64');
    assert.equal(derived, keys[0]?.publicKey);
    const other = await dkimSigningKey(db.pool, { id: 'kek-2', key: kek.key });
    assert.ok(!other.ok && other.error.kind === 'kek-mismatch');
    const { rows } = await db.pool.query<{ private_key: Buffer }>('select private_key from mail_dkim_keys');
    assert.ok(rows.every((row) => !row.private_key.includes('PRIVATE KEY')));
});
