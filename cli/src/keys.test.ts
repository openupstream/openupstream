import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Key } from '@openupstream/sdk';
import { deletionNotice, formatKey, formatKeys, grantHolder, parseKeyAccess } from './keys.js';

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
