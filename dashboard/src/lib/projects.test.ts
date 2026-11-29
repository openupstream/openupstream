import assert from 'node:assert/strict';
import { test } from 'node:test';
import { grantedDatabases, projectNameProblem, projectsOf, resourcesLabel } from './projects';

test('a Project name is a DNS label that the Account does not have yet', () => {
    assert.equal(projectNameProblem('staging', [{ name: 'production' }]), undefined);
    assert.match(projectNameProblem('Staging', []) ?? '', /Lowercase/);
    assert.match(projectNameProblem('-x', []) ?? '', /Lowercase/);
    assert.match(projectNameProblem('1st', []) ?? '', /Lowercase/);
    assert.match(projectNameProblem('', []) ?? '', /Lowercase/);
    assert.equal(projectNameProblem('production', [{ name: 'production' }]), 'A Project named production exists.');
});

test('the Projects of one Account are listed by name, without those of another', () => {
    const project = (accountId: string, name: string) => ({ id: `${accountId}-${name}`, accountId, name, createdAt: '2026-11-15T00:00:00Z' });
    const projects = [project('a', 'staging'), project('b', 'other'), project('a', 'production')];
    assert.deepEqual(projectsOf({ id: 'a' }, projects).map((p) => p.name), ['production', 'staging']);
    assert.deepEqual(projectsOf({ id: 'c' }, projects), []);
});

test("a Member without a role sees only the Databases they hold a grant on, with its level", () => {
    const databases = [{ id: 'd1', name: 'orders' }, { id: 'd2', name: 'events' }, { id: 'd3', name: 'audit' }];
    const grants = [
        { databaseId: 'd3', access: 'owner' as const },
        { databaseId: 'd1', access: 'read' as const },
        { databaseId: 'elsewhere', access: 'write' as const },
    ];
    assert.deepEqual(
        grantedDatabases(databases, grants).map(({ database, access }) => `${database.name}:${access}`),
        ['orders:read', 'audit:owner'],
    );
    assert.deepEqual(grantedDatabases(databases, []), []);
});

test('what a Project holds is counted per kind, without the kinds it has none of', () => {
    assert.equal(resourcesLabel({ databases: 1, services: 2, jobs: 0, buckets: 1 }), '1 Database, 2 Services, 1 Bucket');
    assert.equal(resourcesLabel({ databases: 0, services: 0, jobs: 4, buckets: 0 }), '4 Jobs');
    assert.equal(resourcesLabel({ databases: 0, services: 0, jobs: 0, buckets: 0 }), 'empty');
    assert.equal(resourcesLabel(undefined), undefined);
});
