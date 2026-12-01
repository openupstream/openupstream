import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Key } from '@openupstream/sdk';
import { deletionNotice, formatKey, formatKeyCalls, formatKeys, grantHolder, parseCallLimit, parseKeyAccess } from './keys.js';

const key = (over: Partial<Key> = {}): Key => ({
    id: '7b0c1c0e-5d0a-4a43-9f3e-000000000001',
    projectId: '7b0c1c0e-5d0a-4a43-9f3e-000000000002',
    name: 'site-passwords',
    version: 3,
    state: 'active',
    deletesAt: null,
    createdAt: '2026-11-01T08:00:00.000Z',
    rotatedAt: '2026-11-20T09:30:00.000Z',
    grants: [],
    ...over,
});
const pending = key({ name: 'old', version: 1, state: 'pending-deletion', deletesAt: '2026-12-05T14:07:31.000Z' });

test('a line per Key has its name, version, last rotation and state', () => {
    assert.deepEqual(formatKeys([key(), pending]), [
        'site-passwords                   v3    rotated 2026-11-20  active',
        'old                              v1    rotated 2026-11-20  pending deletion, erased 2026-12-05 14:07 UTC',
    ]);
    assert.deepEqual(formatKeys([]), []);
});

test('show lists a Key in full and never any material', () => {
    assert.deepEqual(formatKey(key()), [
        'Name:      site-passwords',
        'Id:        7b0c1c0e-5d0a-4a43-9f3e-000000000001',
        'Version:   3',
        'State:     active',
        'Created:   2026-11-01T08:00:00.000Z',
        'Rotated:   2026-11-20T09:30:00.000Z',
        'Grants:    none; nothing can encrypt or decrypt with it yet (oup key grant)',
    ]);
    const granted = key({
        grants: [
            { holder: 'service', id: 's1', name: 'api', access: 'encrypt', createdAt: 'c' },
            { holder: 'job', id: 'j1', name: 'apply', access: 'decrypt', createdAt: 'c' },
        ],
    });
    assert.deepEqual(formatKey(granted).slice(6), ['Grants:    service api: encrypt', '           job apply: decrypt']);
    assert.equal(formatKey(pending)[3], 'State:     pending deletion, erased 2026-12-05 14:07 UTC');
});

test('delete says when the Key is erased and how to restore it', () => {
    assert.equal(
        deletionNotice(pending, 'shop'),
        'old in shop is pending deletion and refuses every call from now on. It is erased 2026-12-05 14:07 UTC; what it encrypted is unreadable after that. Until then: oup key restore old',
    );
});

test('a grant names one Service or one Job and a level', () => {
    assert.deepEqual(grantHolder('api', undefined), { ok: true, value: { holder: 'service', name: 'api' } });
    assert.deepEqual(grantHolder(undefined, 'apply'), { ok: true, value: { holder: 'job', name: 'apply' } });
    assert.equal(grantHolder(undefined, undefined).ok, false);
    assert.equal(grantHolder('api', 'apply').ok, false);
    assert.deepEqual(parseKeyAccess('decrypt'), { ok: true, value: 'decrypt' });
    for (const bad of [undefined, 'read', 'Encrypt', '']) {
        assert.equal(parseKeyAccess(bad).ok, false, String(bad));
    }
});

test('a line per call says when, who, what, how it ended, the version and the context', () => {
    const base = { id: '1', holderId: 's1', calls: 1 };
    assert.deepEqual(
        formatKeyCalls([
            { ...base, at: '2026-11-28T22:10:05.123Z', holder: 'job', holderName: 'apply', operation: 'decrypt', outcome: 'ok', version: 2, context: { user: '42' } },
            { ...base, at: '2026-11-28T22:10:04.000Z', holder: 'service', holderName: 'api', operation: 'decrypt', outcome: 'forbidden', version: null, context: null },
            { ...base, at: '2026-11-28T22:09:00.000Z', holder: 'service', holderName: null, operation: 'encrypt', outcome: 'rate-limited', version: null, context: null, calls: 4980 },
            { ...base, at: '2026-11-28T22:08:00.000Z', holder: 'service', holderName: 'api', operation: 'encrypt', outcome: 'ok', version: 2, context: null, calls: 1200 },
        ]),
        [
            '2026-11-28 22:10:05  job apply                    decrypt  ok v2  {"user":"42"}',
            '2026-11-28 22:10:04  service api                  decrypt  forbidden',
            '2026-11-28 22:09:00  service s1                   encrypt  rate-limited ×4980',
            '2026-11-28 22:08:00  service api                  encrypt  ok ×1200 v2',
        ],
    );
});

test('--limit is 100 by default and at most 1000', () => {
    assert.deepEqual(parseCallLimit(undefined), { ok: true, value: 100 });
    assert.deepEqual(parseCallLimit('1000'), { ok: true, value: 1000 });
    for (const bad of ['0', '1001', '-1', 'ten', '']) {
        assert.equal(parseCallLimit(bad).ok, false, bad);
    }
});
