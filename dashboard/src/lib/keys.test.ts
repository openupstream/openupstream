import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accessLabel, callNeedsLook, callerLabel, contextLabel, grantLabel, keyStateLabel, outcomeLabel } from './keys';

test('a Key is active or says when it is erased', () => {
    assert.equal(keyStateLabel({ state: 'active', deletesAt: null }), 'active');
    assert.match(keyStateLabel({ state: 'pending-deletion', deletesAt: '2026-12-05T14:07:31.000Z' }), /^pending deletion, erased .*2026/);
});

test('a grant says who may do what', () => {
    assert.equal(accessLabel('both'), 'encrypt and decrypt');
    assert.equal(grantLabel({ holder: 'service', name: 'api', access: 'encrypt' }), 'Service api: encrypt');
    assert.equal(grantLabel({ holder: 'job', name: 'apply', access: 'both' }), 'Job apply: encrypt and decrypt');
});

test('a call names its caller as it was called then, and how it ended', () => {
    assert.equal(callerLabel({ holder: 'job', holderName: 'apply', holderId: 'j1' }), 'Job apply');
    assert.equal(callerLabel({ holder: 'service', holderName: null, holderId: 's1' }), 'Service s1');
    assert.deepEqual(
        (['ok', 'forbidden', 'pending-deletion', 'invalid', 'cannot-decrypt'] as const).map((outcome) => outcomeLabel({ outcome, calls: 1 })),
        ['ok', 'refused: no grant', 'refused: Key pending deletion', 'invalid request', 'could not decrypt'],
    );
    assert.equal(outcomeLabel({ outcome: 'rate-limited', calls: 4980 }), 'rate limited (4980 calls)');
    assert.equal(outcomeLabel({ outcome: 'rate-limited', calls: 1 }), 'rate limited (1 call)');
    assert.equal(outcomeLabel({ outcome: 'ok', calls: 1200 }), 'ok (1200 calls)', 'the equal calls of a minute are one record');
    assert.equal(outcomeLabel({ outcome: 'forbidden', calls: 2 }), 'refused: no grant (2 calls)');
    assert.equal(callNeedsLook({ outcome: 'ok' }), false);
    assert.equal(callNeedsLook({ outcome: 'cannot-decrypt' }), true);
});

test('a context is listed by name, and nothing for none', () => {
    assert.equal(contextLabel({ user: '42', site: 'freelance.de' }), 'site=freelance.de, user=42');
    assert.equal(contextLabel({}), '');
    assert.equal(contextLabel(null), '');
});
