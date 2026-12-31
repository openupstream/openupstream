import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MailDomain } from '@openupstream/sdk';
import { formatMailDomains, formatMailGrants, formatMailRecords, mailDomainNamed, mailDomainState, mailMessage } from './mail.js';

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

test('a Message has only what was given', () => {
    const message = { from: 'a@b.example', to: ['c@d.example'], subject: 'Hi', text: 'Hello' };
    assert.deepEqual(mailMessage({ ...message, cc: undefined, html: undefined, attachments: [] }), message);
    const attachments = [{ filename: 'a', content: '' }];
    assert.deepEqual(mailMessage({ ...message, bcc: ['e@f.example'], attachments }), { ...message, bcc: ['e@f.example'], attachments });
});
