import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rateLimiter } from './limit.js';

test('a bucket gives its burst at once, then its rate, and fills up again when left alone', () => {
    let now = 0;
    const limiter = rateLimiter({ perSecond: 20, burst: 40 }, () => now);
    const taken = (n: number) => Array.from({ length: n }, () => limiter.take('a')).filter(Boolean).length;
    assert.equal(taken(100), 40);
    now += 1000;
    assert.equal(taken(100), 20, 'a second later, a second of the rate');
    now += 500;
    assert.equal(taken(100), 10);
    now += 60_000;
    assert.equal(taken(100), 40, 'never more than the burst');
});

test('each key has its own bucket; `has` looks without taking', () => {
    let now = 0;
    const limiter = rateLimiter({ perSecond: 1, burst: 2 }, () => now);
    assert.deepEqual([limiter.take('a'), limiter.take('a'), limiter.take('a')], [true, true, false]);
    assert.equal(limiter.take('b'), true);
    assert.equal(limiter.has('a'), false);
    assert.equal(limiter.has('b'), true);
    assert.equal(limiter.has('b'), true);
    assert.equal(limiter.has('never seen'), true);
    now += 1000;
    assert.equal(limiter.has('a'), true);
});

test('buckets left alone long enough to be full are forgotten', () => {
    let now = 0;
    const limiter = rateLimiter({ perSecond: 20, burst: 40 }, () => now);
    for (let n = 0; n < 500; n++) {
        limiter.take(`pod-${n}`);
    }
    assert.equal(limiter.size(), 500);
    now += 2000;
    for (let n = 0; n < 500; n++) {
        limiter.take('busy');
    }
    assert.equal(limiter.size(), 1, 'only the one still in use');
});
