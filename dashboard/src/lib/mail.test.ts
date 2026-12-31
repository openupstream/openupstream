import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lostFrom, mailDomainLabel, mailDomainProblem, mailEventLabel, mailRates, purposeLabel, typedLimit, webhookLabel, webhookProblem } from './mail';
import { shownSections } from './sections';

const at = '2026-12-31T09:00:00.000Z';

test('a Mail domain is named by its verification', () => {
    assert.equal(mailDomainLabel({ verification: { state: 'pending', lostAt: null } }), 'not verified yet');
    assert.equal(mailDomainLabel({ verification: { state: 'pending', lostAt: at } }), 'no longer verified');
    assert.equal(mailDomainLabel({ verification: { state: 'verified', verifiedAt: at, failingSince: null } }), 'verified');
    assert.equal(mailDomainLabel({ verification: { state: 'verified', verifiedAt: at, failingSince: at } }), 'verified, records missing');
});

test('a verified one without its records is lost after the grace period', () => {
    assert.equal(lostFrom({ verification: { state: 'verified', verifiedAt: at, failingSince: at } })?.toISOString(), '2027-01-03T09:00:00.000Z');
    assert.equal(lostFrom({ verification: { state: 'verified', verifiedAt: at, failingSince: null } }), undefined);
});

test('a new Mail domain is checked before it is sent', () => {
    assert.equal(mailDomainProblem('example.com', []), undefined);
    assert.equal(mailDomainProblem('', []), 'Enter a domain.');
    assert.match(mailDomainProblem('localhost', []) ?? '', /at least one dot/);
    assert.match(mailDomainProblem('example.com', [{ domain: 'example.com' }]) ?? '', /already/);
    assert.equal(purposeLabel({ purpose: 'dkim', required: true }), 'DKIM, required');
});

test('the Mail section shows only where the installation has Mail', () => {
    assert.ok(shownSections({ dns: false, mail: true }).some((section) => section.id === 'mail'));
    assert.ok(!shownSections({ dns: true, mail: false }).some((section) => section.id === 'mail'));
});

test('an event says why it bounced, and a webhook whether it works', () => {
    assert.equal(mailEventLabel({ type: 'bounced', bounce: 'address' }), 'bounced: no such address');
    assert.equal(mailEventLabel({ type: 'complained', bounce: null }), 'reported as spam');
    const at = '2026-12-31T08:00:00.000Z';
    assert.deepEqual([{ failingSince: null, lastSuccessAt: null }, { failingSince: null, lastSuccessAt: at }, { failingSince: at, lastSuccessAt: at }].map(webhookLabel), ['not called yet', 'working', 'failing']);
    assert.equal(webhookProblem('https://shop.example/hooks'), undefined);
    assert.ok(webhookProblem('http://shop.example/') !== undefined && webhookProblem('shop') !== undefined);
});

test("an Account's rates are of what they are judged by, and a typed limit is a number or none", () => {
    assert.equal(mailRates({ week: { delivered: 1980, noAddress: 15, bounced: 5, complained: 2 } }), '15 missing addresses (0.75 %), 2 complaints (0.1 %)');
    assert.equal(mailRates({ week: { delivered: 0, noAddress: 0, bounced: 0, complained: 0 } }), '0 missing addresses (0 %), 0 complaints (0 %)');
    assert.deepEqual([' 500 ', '', '1.5', '-1', '99999999'].map(typedLimit), [500, null, undefined, undefined, undefined]);
});
