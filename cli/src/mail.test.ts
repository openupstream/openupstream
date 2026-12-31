import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MailDomain, MailEvent } from '@openupstream/sdk';
import { formatMailDomains, formatMailEvents, formatMailGrants, formatMailRecords, formatMailSending, formatMailSuppressions, formatMailWebhook, mailDomainNamed, mailDomainState, mailLogQuery, mailMessage } from './mail.js';

const mail = (over: Partial<MailDomain> = {}): MailDomain => ({
    id: '7b0c1c0e-5d0a-4a43-9f3e-000000000001',
    projectId: '7b0c1c0e-5d0a-4a43-9f3e-000000000002',
    domain: 'example.com',
    verification: { state: 'pending', lostAt: null },
    records: [
        { purpose: 'dkim', required: true, type: 'CNAME', name: 'oup1._domainkey.example.com', value: 'x.oup1.dkim.oupmail.net', state: 'found' },
        { purpose: 'dkim', required: true, type: 'CNAME', name: 'oup2._domainkey.example.com', value: 'x.oup2.dkim.oupmail.net', state: 'different' },
        { purpose: 'dmarc', required: false, type: 'TXT', name: '_dmarc.example.com', value: 'v=DMARC1; p=none', state: 'missing' },
    ],
    checkedAt: null,
    createdAt: '2026-12-31T08:00:00.000Z',
    ...over,
});

test('a Mail domain says whether it is verified, and since when not', () => {
    const at = '2026-12-31T09:30:00.000Z';
    assert.equal(mailDomainState(mail()), 'not verified');
    assert.equal(mailDomainState(mail({ verification: { state: 'pending', lostAt: at } })), 'not verified since 2026-12-31 09:30 UTC');
    assert.equal(mailDomainState(mail({ verification: { state: 'verified', verifiedAt: at, failingSince: null } })), 'verified');
    assert.match(mailDomainState(mail({ verification: { state: 'verified', verifiedAt: at, failingSince: at } })), /not found since 2026-12-31 09:30 UTC/);
    assert.match(formatMailDomains([mail()])[0] ?? '', /^example\.com +not verified$/);
});

test('its records are grouped by what they are for, with what was found', () => {
    const lines = formatMailRecords(mail().records);
    assert.equal(lines.length, 5);
    assert.match(lines[0] ?? '', /^DKIM, required/);
    assert.equal(lines[1], '  CNAME  oup1._domainkey.example.com   x.oup1.dkim.oupmail.net   (found)');
    assert.match(lines[2] ?? '', /has another value/);
    assert.match(lines[3] ?? '', /^DMARC, recommended/);
});

test('a Mail domain is named by its domain', () => {
    assert.ok(mailDomainNamed([mail()], 'example.com', 'shop').ok);
    assert.deepEqual(mailDomainNamed([mail()], 'other.com', 'shop'), { ok: false, error: 'no Mail domain other.com in shop; oup mail domain list shows them' });
});

test('its grants are named, and none says who can send then', () => {
    const createdAt = '2026-12-31T08:00:00.000Z';
    assert.match(formatMailGrants(mail())[0] ?? '', /^GRANTS: none/);
    assert.deepEqual(formatMailGrants(mail({ grants: [{ holder: 'service', id: 's', name: 'api', createdAt }, { holder: 'job', id: 'j', name: 'digest', createdAt }] })), ['GRANTS: service api, job digest']);
});

const event = (over: Partial<MailEvent> = {}): MailEvent => ({
    id: '7', at: '2026-12-31T09:30:05.123Z', messageId: 'm-1', type: 'delivered', from: 'hi@example.com', recipient: 'ada@a.example',
    bounce: null, response: '250 ok', code: 250, status: null, host: 'mx.a.example', encrypted: true, ...over,
});

test('the log says what happened to whom, with nothing a terminal would obey', () => {
    assert.deepEqual(formatMailEvents([event(), event({ type: 'complained', recipient: null, response: null, encrypted: null })]), [
        '2026-12-31 09:30:05  delivered  ada@a.example                    m-1  250 ok',
        '2026-12-31 09:30:05  complained (recipient not named)            m-1',
    ]);
    const [bounced = ''] = formatMailEvents([event({ type: 'bounced', bounce: 'address', response: '550 \u001b[31mno\r\nsuch user' })]);
    assert.ok(bounced.endsWith('no such address, now on the Suppression list: 550  [31mno such user'), bounced);
    assert.match(formatMailEvents([event({ encrypted: false })])[0] ?? '', /not encrypted/);
});

test("the log's options are checked", () => {
    assert.deepEqual(mailLogQuery({}), { ok: true, value: {} });
    assert.deepEqual(mailLogQuery({ limit: '5', message: 'm', recipient: 'a@b.c', type: 'bounced' }), { ok: true, value: { limit: 5, messageId: 'm', recipient: 'a@b.c', type: 'bounced' } });
    for (const wrong of [{ limit: '0' }, { limit: '1001' }, { limit: 'x' }, { type: 'lost' }]) {
        assert.equal(mailLogQuery(wrong).ok, false);
    }
});

test('a webhook says whether it works, and its secret only when it is given', () => {
    const at = '2026-12-31T09:30:00.000Z';
    const webhook = { url: 'https://shop.example/hooks', createdAt: at, lastSuccessAt: null, failingSince: null, lastError: null, waiting: 0 };
    assert.deepEqual(formatMailWebhook(webhook), ['https://shop.example/hooks', '  not called yet']);
    assert.match(formatMailWebhook({ ...webhook, lastSuccessAt: at }).join(), /works; last event taken 2026-12-31 09:30 UTC/);
    assert.match(formatMailWebhook({ ...webhook, failingSince: at, lastError: 'it answered 500', waiting: 3 }).join(), /fails since .*: it answered 500,  3 events wait, each 72 hours/);
    assert.match(formatMailWebhook({ ...webhook, secret: 'whsec_x' }).join(), /shown this once: whsec_x/);
});

test('a suppressed address says why', () => {
    assert.match(formatMailSuppressions([{ id: '1', address: 'ada@a.example', reason: 'complained', createdAt: '2026-12-31T09:30:00.000Z' }])[0] ?? '', /^ada@a\.example +complained +2026-12-31 09:30 UTC$/);
});

test('a Message has only what was given', () => {
    const message = { from: 'a@b.example', to: ['c@d.example'], subject: 'Hi', text: 'Hello' };
    assert.deepEqual(mailMessage({ ...message, cc: undefined, html: undefined, attachments: [] }), message);
    const attachments = [{ filename: 'a', content: '' }];
    assert.deepEqual(mailMessage({ ...message, bcc: ['e@f.example'], attachments }), { ...message, bcc: ['e@f.example'], attachments });
});

test('the status says what is left, probation and a pause', () => {
    const lines = formatMailSending({ probation: true, sendLimit: 200, acceptedLast24h: 12, paused: null }, 'Acme');
    assert.deepEqual([lines[0], lines.length], ['Acme may send.', 3]);
    assert.match(lines[1] ?? '', /12 of 200 recipients/);
    const paused = formatMailSending({ probation: false, sendLimit: 10_000, acceptedLast24h: 12, paused: { at: '2026-12-31T09:30:00.000Z', reason: 'complaints' } }, 'Acme');
    assert.equal(paused.length, 2);
    assert.match(paused[0] ?? '', /paused since 2026-12-31 09:30 UTC: too many recipients reported/);
});
