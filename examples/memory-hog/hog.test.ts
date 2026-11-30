import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hogPlan, nextStepMb } from './hog.js';

test('defaults fill 16 MB a second without end', () => {
    assert.deepEqual(hogPlan({}), { ok: true, value: { targetMb: undefined, stepMb: 16, intervalMs: 1000 } });
});

test('a target stops the filling there', () => {
    const plan = hogPlan({ HOG_MB: '40', HOG_STEP_MB: '16' });
    assert.ok(plan.ok);
    assert.deepEqual([0, 16, 32, 40].map((held) => nextStepMb(plan.value, held)), [16, 16, 8, 0]);
    assert.equal(nextStepMb({ targetMb: undefined, stepMb: 16, intervalMs: 1000 }, 4000), 16);
});

test('settings that are not whole numbers in range are refused', () => {
    assert.equal(hogPlan({ HOG_MB: 'lots' }).ok, false);
    assert.equal(hogPlan({ HOG_STEP_MB: '0' }).ok, false);
    assert.equal(hogPlan({ HOG_INTERVAL_MS: '5' }).ok, false);
});
