import assert from 'node:assert/strict';
import { test } from 'node:test';

import { affecting, rangeIsPublished, releaseStep } from './release.mjs';

const update = (name, ecosystem) => ({
  headRefName: `dependabot/${ecosystem}/${name}-2.0.1`,
  messages: [`Bump\n\n---\nupdated-dependencies:\n- dependency-name: ${name}\n  dependency-version: 2.0.1\n...\n`],
});

test('only npm updates of a runtime dependency affect a package', () => {
  const ws = update('ws', 'npm_and_yarn');
  assert.deepEqual(affecting([ws, update('vite', 'npm_and_yarn'), update('ws', 'cargo')], ['ws', 'pg']), [ws]);
});

test('the CLI needs an SDK on npm that its range takes', () => {
  assert.equal(rangeIsPublished('^0.23.0', ['0.21.0', '0.22.0']), false);
  assert.equal(rangeIsPublished('^0.23.0', ['0.22.0', '0.23.1']), true);
});

test('an unreleased version is tagged, a released one is raised first', () => {
  const state = { version: '0.17.0', releasedVersion: '0.16.0', needed: true, sdkReady: true };
  assert.deepEqual(releaseStep({ ...state, needed: false }), { step: 'none' });
  assert.deepEqual(releaseStep(state), { step: 'tag', version: '0.17.0' });
  assert.equal(releaseStep({ ...state, sdkReady: false }).step, 'sdk-first');
  assert.deepEqual(releaseStep({ ...state, releasedVersion: '0.17.0' }), { step: 'raise', version: '0.17.1' });
  assert.equal(releaseStep({ ...state, version: '0.15.0' }).step, 'manual');
  assert.equal(releaseStep({ ...state, version: '0.18.0-beta.1' }).step, 'manual');
});
