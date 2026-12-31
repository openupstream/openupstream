import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DNS_RECORD_TYPES, type DnsZone } from '@openupstream/sdk';
import { NEW_RECORD, RECORD_TYPES, dnsDomainProblem, dsText, fieldsOf, recordInput, recordProblem, zoneLabel } from './dns';
import { shownSections } from './sections';

const at = '2026-12-31T09:00:00.000Z';
const verified = { state: 'verified', verifiedAt: at, by: 'txt' } as const;
const zone = (over: Partial<DnsZone>) => ({ verification: verified, publication: { state: 'published', reason: null }, delegation: null, ...over }) as DnsZone;

test('a domain is named by how far it is', () => {
    assert.equal(zoneLabel(zone({ verification: { state: 'pending', txtRecord: { name: '', value: '' }, nameservers: [] } })), 'not verified yet');
    assert.equal(zoneLabel(zone({ publication: { state: 'waiting', reason: null } })), 'being published');
    assert.equal(zoneLabel(zone({ publication: { state: 'refused', reason: 'x' } })), 'refused');
    assert.equal(zoneLabel(zone({})), 'waiting for its nameservers');
    assert.equal(zoneLabel(zone({ delegation: { state: 'partly', nameservers: [], checkedAt: at } })), 'other nameservers too');
    assert.equal(zoneLabel(zone({ delegation: { state: 'active', nameservers: [], checkedAt: at } })), 'in use');
});

test('a new domain is checked before it is sent', () => {
    assert.equal(dnsDomainProblem('example.com', []), undefined);
    assert.equal(dnsDomainProblem('', []), 'Enter a domain.');
    assert.match(dnsDomainProblem('localhost', []) ?? '', /at least one dot/);
    assert.match(dnsDomainProblem('example.com', [{ domain: 'example.com' }]) ?? '', /already/);
});

test('a record form takes the name alone, in full, or none for the domain itself', () => {
    const name = (typed: string) => {
        const input = recordInput({ ...NEW_RECORD, name: typed, value: '203.0.113.7' }, 'example.com');
        return typeof input === 'string' ? input : input.name;
    };
    assert.deepEqual(['www', 'WWW.example.com.', '', '@', 'example.com', '*.dev'].map(name), ['www', 'www', '@', '@', '@', '*.dev']);
    assert.deepEqual(recordInput({ ...NEW_RECORD, type: 'PLATFORM', ttl: '' }, 'example.com'), { name: '@', type: 'PLATFORM' });
    assert.deepEqual(recordInput({ ...NEW_RECORD, type: 'TXT', value: '"v=spf1 " "-all"' }, 'example.com'), { name: '@', type: 'TXT', ttl: 300, value: 'v=spf1 -all' });
    assert.equal(recordInput(NEW_RECORD, 'example.com'), 'Enter a value.');
    assert.match(String(recordInput({ ...NEW_RECORD, value: 'x', ttl: '10' }, 'example.com')), /60 to 604800/);
    assert.match(String(recordInput({ ...NEW_RECORD, value: 'x', ttl: '' }, 'example.com')), /TTL/);
});

test('a record is edited as it was typed, and every type can be chosen', () => {
    const record = { id: 'r', name: '@', type: 'MX', value: '10 mail.example.com', ttl: 60, state: 'applied', reason: null, createdAt: at } as const;
    assert.deepEqual(fieldsOf(record), { name: '', type: 'MX', value: '10 mail.example.com', ttl: '60' });
    assert.deepEqual(RECORD_TYPES.map(({ type }) => type), [...DNS_RECORD_TYPES]);
});

test('a record says when the nameservers do not have it, once the domain is verified', () => {
    assert.equal(recordProblem({ state: 'applied', reason: null }, { verification: verified }), undefined);
    assert.equal(recordProblem({ state: 'waiting', reason: null }, { verification: verified }), 'being published');
    assert.equal(recordProblem({ state: 'refused', reason: 'no' }, { verification: verified }), 'refused: no');
    assert.equal(recordProblem({ state: 'waiting', reason: null }, { verification: { state: 'pending', txtRecord: { name: '', value: '' }, nameservers: [] } }), undefined);
    assert.equal(dsText({ keyTag: 1, algorithm: 13, digestType: 2, digest: 'AB' }), '1 13 2 AB');
});

test('the DNS section shows only where the installation has DNS hosting', () => {
    assert.ok(shownSections({ dns: true, mail: false }).some((section) => section.id === 'dns'));
    assert.ok(!shownSections({ dns: false, mail: true }).some((section) => section.id === 'dns'));
});
