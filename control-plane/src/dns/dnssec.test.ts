import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dsRecordOf, hasOurDs, keyNeeded } from './dnssec.js';

/** As bunny.net answered it for a throwaway zone (2026-12-31), with the DS record it made of it. */
const DOMAIN = 'dnssec-check-fdfd4939.openupstream.com';
const KEY = '257 3 13 UmQJqFJiY2s074KAAcVKB3pVQ7LOWcMUj9BcWO8N9sxFLxY9qPB4IkipGyyzAXJULSiS21DF0Te71r6B8QpdLw==';
const DIGEST = '2B7347E6546705C5A2C3234BF480C4658EED3FB13F5A9E62F0894A2E5740D0DB';
const DS = `60124 13 2 ${DIGEST}`;

test("a key's DS record is the one the DNS provider makes of it", () => {
    const ds = dsRecordOf(DOMAIN, KEY);
    assert.deepEqual(ds && [ds.keyTag, ds.algorithm, ds.digestType, ds.digest, ds.flags], [60124, 13, 2, DIGEST, 257]);
    assert.equal(dsRecordOf(DOMAIN, 'no key'), undefined);
});

test("the parent's DS records are ours when one is for the key", () => {
    assert.equal(hasOurDs(DOMAIN, KEY, ['1 8 2 AB', DS]), true);
    for (const records of [null, [], ['1 8 2 AB'], [`60125 13 2 ${DIGEST}`], [`60124 13 9 ${DIGEST}`], [`60124 13 2 ${DIGEST.replace('2B', '2C')}`]]) {
        assert.equal(hasOurDs(DOMAIN, KEY, records), false, String(records));
    }
    assert.equal(hasOurDs('other.example', KEY, [DS]), false);
    assert.equal(hasOurDs(DOMAIN, null, [DS]), false);
});

test('a key is needed while its DS record is there, and until caches have dropped it', () => {
    const now = new Date('2026-12-31T12:00:00Z');
    const later = new Date('2027-01-01T12:00:00Z');
    const zone = { domain: DOMAIN, dnskey: KEY, parent_ds: [DS], ds_cached_until: null };
    assert.deepEqual(keyNeeded(zone, now), { until: null });
    assert.deepEqual(keyNeeded({ ...zone, parent_ds: [], ds_cached_until: later }, now), { until: later });
    assert.equal(keyNeeded({ ...zone, parent_ds: [], ds_cached_until: now }, later), undefined);
    assert.equal(keyNeeded({ ...zone, parent_ds: ['1 8 2 AB'] }, now), undefined);
});
