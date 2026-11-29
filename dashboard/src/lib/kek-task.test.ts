import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kekCopyText, kekSavedLine, looksLikeSha256 } from './kek-task';

test('the copy names both values of the Secret, one per line', () => {
    assert.equal(kekCopyText({ id: 'kek-20261128', key: 'AAAA', sha256: 'f'.repeat(64) }), 'SECRETS_KEK_ID=kek-20261128\nSECRETS_KEK=AAAA\n');
});

test('a saved task says who and which day; an open one says nothing', () => {
    assert.equal(kekSavedLine({ id: 'kek-1', saved: null }), undefined);
    assert.equal(
        kekSavedLine({ id: 'kek-1', saved: { by: 'ada@example.test', at: '2026-11-29T14:03:11.000Z' } }),
        'The key-encryption key kek-1 was saved by ada@example.test on 2026-11-29.',
    );
});

test('a SHA-256 is 64 hex digits, however it was pasted', () => {
    assert.ok(looksLikeSha256(` ${'A1'.repeat(32)}\n`));
    assert.ok(!looksLikeSha256('a1'.repeat(31)));
    assert.ok(!looksLikeSha256('z'.repeat(64)));
});
