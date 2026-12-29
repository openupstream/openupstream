import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checksProblem, decideMerge, isCompatible, isSecurityUpdate, nextPatch, updatedDependencies } from './rules.mjs';

const single = (from, to) => `Bump cross-spawn from ${from} to ${to}

Bumps [cross-spawn](https://github.com/moxystudio/node-cross-spawn) from ${from} to ${to}.
- [Commits](https://github.com/moxystudio/node-cross-spawn/compare/v${from}...v${to})

---
updated-dependencies:
- dependency-name: cross-spawn
  dependency-version: ${to}
  dependency-type: indirect
...

Signed-off-by: dependabot[bot] <support@github.com>`;

const grouped = (group, second = 'Updates `ws` from 8.18.0 to 8.22.1') => `Bump the ${group} group with 2 updates

Bumps the ${group} group with 2 updates: [@hono/node-server](https://x) and [ws](https://y).

Updates \`@hono/node-server\` from 2.1.3 to 2.1.6
- [Commits](https://x/compare/v2.1.3...v2.1.6)

${second}

---
updated-dependencies:
- dependency-name: "@hono/node-server"
  dependency-version: 2.1.6
  dependency-type: direct:production
  dependency-group: ${group}
- dependency-name: ws
  dependency-version: 8.22.1
  dependency-type: indirect
  dependency-group: ${group}
...
`;

const commit = (message) => ({ author: 'dependabot[bot]', verified: true, message });
const passed = (name) => ({ name, status: 'completed', conclusion: 'success' });
const pull = (message, changes = {}) => ({
  number: 1,
  fork: false,
  mergeable: 'MERGEABLE',
  queueRemovals: 0,
  checks: [passed('build'), passed('test')],
  commits: [commit(message)],
  ...changes,
});
const actionOf = (pr) => decideMerge(pr, ['build', 'test']).action;

test('a caret range decides what is compatible', () => {
  assert.equal(isCompatible('7.0.6', '7.1.2'), true);
  assert.equal(isCompatible('7.0.6', '8.0.0'), false);
  assert.equal(isCompatible('0.23.46', '0.23.49'), true);
  assert.equal(isCompatible('0.23.46', '0.24.0'), false);
  assert.equal(isCompatible('0.0.3', '0.0.4'), false);
  assert.equal(isCompatible('1.2.3', '1.2.2'), false);
  assert.equal(isCompatible('1.2.3', '1.3.0-beta.1'), false);
  assert.equal(isCompatible('4', '4.2.1'), true);
  assert.equal(nextPatch('0.17.9'), '0.17.10');
  assert.equal(nextPatch('0.18.0-beta.1'), undefined);
});

test('the metadata block names the dependencies', () => {
  assert.deepEqual(updatedDependencies(grouped('security')), [
    { name: '@hono/node-server', group: 'security' },
    { name: 'ws', group: 'security' },
  ]);
  assert.deepEqual(updatedDependencies('Bump x from 1 to 2'), []);
});

test('an alert or the security group makes an update a security update', () => {
  assert.equal(isSecurityUpdate(pull(single('7.0.6', '7.1.2')), [1]), true);
  assert.equal(isSecurityUpdate(pull(single('7.0.6', '7.1.2')), [2]), false);
  assert.equal(isSecurityUpdate(pull(grouped('security')), []), true);
  assert.equal(isSecurityUpdate(pull(grouped('actions')), []), false);
  const byPerson = { ...commit(grouped('security')), author: 'someone' };
  assert.equal(isSecurityUpdate(pull('', { commits: [byPerson] }), []), false);
});

test('compatible updates with passed checks merge', () => {
  assert.equal(actionOf(pull(single('7.0.6', '7.1.2'))), 'merge');
  assert.equal(actionOf(pull(grouped('security'))), 'merge');
  assert.equal(actionOf(pull(grouped('security', 'Removes `ws`'))), 'merge');
});

test('what may break, or cannot be read, is left to a person', () => {
  assert.equal(actionOf(pull(single('7.0.6', '8.0.0'))), 'manual');
  assert.equal(actionOf(pull(grouped('security', 'Updates `ws` from 7.5.0 to 8.22.1'))), 'manual');
  assert.equal(actionOf(pull(grouped('security', ''))), 'manual');
  assert.equal(actionOf(pull(grouped('security', 'Updates `ws` from 8.18.0 to a git commit'))), 'manual');
  assert.equal(actionOf(pull('no metadata')), 'manual');
});

test('only a branch of this repository with nothing but Dependabot’s commits merges', () => {
  const update = commit(single('7.0.6', '7.1.2'));
  assert.equal(actionOf(pull('', { commits: [] })), 'manual');
  assert.equal(actionOf(pull('', { commits: [update, { ...update, author: 'someone' }] })), 'manual');
  assert.equal(actionOf(pull('', { commits: [{ ...update, verified: false }] })), 'manual');
  assert.equal(actionOf(pull('', { commits: [update], fork: true })), 'manual');
});

test('checks, conflicts and the merge queue hold a merge back', () => {
  const message = single('7.0.6', '7.1.2');
  const running = { name: 'test', status: 'in_progress', conclusion: null };
  const failed = { name: 'images', status: 'completed', conclusion: 'failure' };
  assert.equal(actionOf(pull(message, { checks: [passed('build'), running] })), 'wait');
  assert.equal(actionOf(pull(message, { checks: [passed('build')] })), 'wait');
  assert.equal(actionOf(pull(message, { checks: [] })), 'wait');
  assert.equal(actionOf(pull(message, { checks: [passed('build'), passed('test'), failed] })), 'manual');
  assert.equal(actionOf(pull(message, { mergeable: 'CONFLICTING' })), 'wait');
  assert.equal(actionOf(pull(message, { queueRemovals: 3 })), 'manual');
  assert.equal(checksProblem([passed('build'), passed('test')], ['build', 'test']), undefined);
});
