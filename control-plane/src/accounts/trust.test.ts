import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ciTokenDeps, claimsOf, normalizedRule, ruleMatches } from './trust.js';

test("GitHub's claims: the branch from refs/heads only, the owner id kept, the repository lowercased", () => {
    const base = { repository: 'Acme/Shop', repository_owner_id: '1001' };
    assert.deepEqual(claimsOf('github', { ...base, ref: 'refs/heads/release/2', environment: 'prod' }), {
        ok: true,
        value: { issuer: 'github', repository: 'acme/shop', ownerId: '1001', branch: 'release/2', environment: 'prod' },
    });
    for (const ref of ['refs/tags/v1', 'refs/pull/3/merge', undefined]) {
        const claims = claimsOf('github', { ...base, ref });
        assert.ok(claims.ok);
        assert.equal(claims.value.branch, null, String(ref));
        assert.equal(claims.value.environment, null);
    }
    assert.equal(claimsOf('github', { repository: 'acme/shop' }).ok, false, 'no owner id');
});

test("GitLab's claims: a branch only for ref_type branch, no owner id", () => {
    assert.deepEqual(claimsOf('gitlab', { project_path: 'Acme/Infra/Shop', ref: 'main', ref_type: 'branch' }), {
        ok: true,
        value: { issuer: 'gitlab', repository: 'acme/infra/shop', ownerId: null, branch: 'main', environment: null },
    });
    const tag = claimsOf('gitlab', { project_path: 'acme/shop', ref: 'v1', ref_type: 'tag' });
    assert.ok(tag.ok);
    assert.equal(tag.value.branch, null);
    assert.equal(claimsOf('gitlab', { ref: 'main' }).ok, false);
});

test('a rule matches its issuer, repository and owner, and its branch and environment only when it names them', () => {
    const run = { issuer: 'github' as const, repository: 'acme/shop', ownerId: '1001', branch: 'main', environment: null };
    const rule = { issuer: 'github' as const, repository: 'acme/shop', ownerId: '1001', branch: null, environment: null };
    assert.equal(ruleMatches(rule, run), true);
    assert.equal(ruleMatches({ ...rule, branch: 'main' }, run), true);
    assert.equal(ruleMatches({ ...rule, branch: 'dev' }, run), false);
    assert.equal(ruleMatches({ ...rule, environment: 'production' }, run), false);
    assert.equal(ruleMatches({ ...rule, ownerId: '666' }, run), false);
    assert.equal(ruleMatches({ ...rule, issuer: 'gitlab', ownerId: null }, run), false);
    assert.equal(ruleMatches({ ...rule, issuer: 'gitlab', ownerId: null }, { ...run, issuer: 'gitlab', ownerId: null }), true, 'GitLab: no owner id');
});

test('rules as typed: lowercased, branch and environment null when left out, malformed ones refused', () => {
    assert.deepEqual(normalizedRule({ issuer: 'github', repository: 'Acme/Shop.js' }), {
        ok: true,
        value: { issuer: 'github', repository: 'acme/shop.js', branch: null, environment: null },
    });
    assert.ok(normalizedRule({ issuer: 'gitlab', repository: 'group/sub/project', branch: 'feature/x', environment: 'review apps' }).ok);
    for (const repository of ['acme', 'acme/shop/extra', '-acme/shop', 'acme/']) {
        assert.equal(normalizedRule({ issuer: 'github', repository }).ok, false, repository);
    }
    for (const branch of ['/main', 'a//b', 'a..b', 'main/', 'x@{1}', 'with space']) {
        assert.equal(normalizedRule({ issuer: 'github', repository: 'acme/shop', branch }).ok, false, branch);
    }
});

test("the owner lookup reads GitHub's numeric id, tells a missing owner from GitHub being unreachable", async () => {
    const answering = (status: number, body: unknown): typeof fetch => async (url) => {
        assert.equal(String(url), 'https://api.github.com/users/acme');
        return new Response(JSON.stringify(body), { status });
    };
    assert.deepEqual(await ciTokenDeps(answering(200, { id: 1001, login: 'acme' })).githubOwnerId('acme'), { ok: true, value: '1001' });
    assert.deepEqual(await ciTokenDeps(answering(404, {})).githubOwnerId('acme'), { ok: false, error: 'not-found' });
    assert.deepEqual(await ciTokenDeps(answering(403, { message: 'rate limit' })).githubOwnerId('acme'), { ok: false, error: 'unavailable' });
    assert.deepEqual(await ciTokenDeps(async () => Promise.reject(new Error('ECONNREFUSED'))).githubOwnerId('acme'), { ok: false, error: 'unavailable' });
});
