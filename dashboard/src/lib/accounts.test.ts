import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceRangesLabel, grantsLabel, invitationTokenFrom, invitationProblem, invitationReach, invitationTokenOf, sameAddress, isCurrentPage, isExpired, isLastOwner, reachLabel, roleLabel, shownAccount, storageOf, trustLabel } from './accounts';

const account = (id: string) => ({ id, name: id, createdAt: '2026-11-15T00:00:00Z', holds: [] });

test('the shown Account is the chosen one while the Member reaches it, else their first', () => {
    const accounts = [account('a'), account('b')];
    assert.equal(shownAccount(accounts, 'b')?.id, 'b');
    assert.equal(shownAccount(accounts, null)?.id, 'a');
    assert.equal(shownAccount(accounts, 'left-since')?.id, 'a');
    assert.equal(shownAccount([], 'a'), undefined);
});

test("a menu item is current on its own page, and Projects on a Project's page too", () => {
    assert.equal(isCurrentPage('/', '/'), true);
    assert.equal(isCurrentPage('/project', '/'), true);
    assert.equal(isCurrentPage('/project/', '/'), true);
    assert.equal(isCurrentPage('/account', '/'), false);
    assert.equal(isCurrentPage('/account', '/account'), true);
    assert.equal(isCurrentPage('/account/', '/account'), true);
    assert.equal(isCurrentPage('/cli', '/account'), false);
});

test('a role and grants are put in words', () => {
    assert.equal(roleLabel('owner'), 'owner');
    assert.equal(roleLabel(null), 'no role');
    assert.equal(roleLabel(undefined), 'no role');
    assert.equal(grantsLabel([]), 'nothing yet');
    const grants = [
        { access: 'read' as const, databaseName: 'orders', projectName: 'production' },
        { access: 'write' as const, databaseName: 'events', projectName: 'staging' },
    ];
    assert.equal(grantsLabel(grants), 'read on production/orders, write on staging/events');
    assert.equal(reachLabel({ role: 'developer', grants: [] }), 'every Project, as developer');
    assert.equal(reachLabel({ role: null, grants: [] }), 'nothing yet');
});

test('an Account token is expired from its expiry on', () => {
    const now = new Date('2026-11-29T12:00:00Z');
    assert.equal(isExpired({ expiresAt: '2026-11-29T12:00:00Z' }, now), true);
    assert.equal(isExpired({ expiresAt: '2026-11-29T12:00:01Z' }, now), false);
    assert.equal(isExpired({ expiresAt: null }, now), false, 'a token for CI does not expire');
});

test('only an owner without another owner beside them is the last one', () => {
    const members = [
        { id: 'm1', role: 'owner' as const },
        { id: 'm2', role: 'developer' as const },
        { id: 'm3', role: null },
    ];
    assert.equal(isLastOwner(members[0]!, members), true);
    assert.equal(isLastOwner(members[1]!, members), false);
    assert.equal(isLastOwner(members[0]!, [...members, { id: 'm4', role: 'owner' as const }]), false);
});

test('storage that the browser blocks is no storage, not an error', () => {
    const storage = { getItem: () => 'a' } as unknown as Storage;
    assert.equal(storageOf(() => storage), storage);
    assert.equal(
        storageOf(() => {
            throw new DOMException('The operation is insecure.', 'SecurityError');
        }),
        undefined,
    );
});

test('an invitation needs an address that is no Member\'s; its reach reads like a Member\'s (decision 142)', () => {
    const members = [{ email: 'Olga@Example.com' }];
    assert.equal(invitationProblem(' dora@example.com ', members), undefined);
    assert.match(invitationProblem('dora', members) ?? '', /e-mail address/);
    assert.match(invitationProblem('olga@example.com', members) ?? '', /Member already/);
    assert.equal(invitationReach({ role: 'developer', grants: [] }), 'every Project, as developer');
    assert.equal(invitationReach({ role: null, grants: [{ access: 'read', databaseName: 'orders', projectName: 'shop' }] }), 'read on shop/orders');
});

test("the invitation page finds the token in the link's fragment only in its form; addresses compare as the API does", () => {
    const token = 'A'.repeat(43);
    assert.equal(invitationTokenOf(`#${token}`), token);
    assert.equal(invitationTokenOf(token), token);
    assert.equal(invitationTokenOf('#short'), undefined);
    assert.equal(invitationTokenOf(''), undefined);
    assert.equal(sameAddress(' Dora@Example.com', 'dora@example.com '), true);
    assert.equal(sameAddress('dora@example.com', 'dora@example.org'), false);
});

test("after madAuth's verification link the page takes the token it kept; the fragment's wins", () => {
    const token = 'B'.repeat(43);
    const other = 'C'.repeat(43);
    assert.equal(invitationTokenFrom('#madauth_verify=xyz', token), token);
    assert.equal(invitationTokenFrom(`#${other}`, token), other);
    assert.equal(invitationTokenFrom('', null), undefined);
    assert.equal(invitationTokenFrom('', 'garbage'), undefined);
});

test('an Account token is usable from anywhere, or from its source ranges', () => {
    assert.equal(sourceRangesLabel([]), 'anywhere');
    assert.equal(sourceRangesLabel(['203.0.113.0/24', '2001:db8::/32']), '203.0.113.0/24, 2001:db8::/32');
});

test('the CI runs a token trusts, with their branch and environment when limited (decision 234)', () => {
    assert.equal(
        trustLabel([
            { issuer: 'github', repository: 'acme/shop', branch: 'main', environment: 'production' },
            { issuer: 'gitlab', repository: 'acme/infra', branch: null, environment: null },
        ]),
        'github acme/shop (branch main, environment production); gitlab acme/infra',
    );
});
