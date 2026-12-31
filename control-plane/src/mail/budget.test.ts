import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAIL_LIMITS } from '@openupstream/sdk';
import { declaredBytes, mailBudget, readWithin, room } from './budget.js';

test('room is reserved per Project and in all, and given back once', () => {
    const budget = room(20, 10);
    const first = budget.reserve('a', 8);
    assert.ok(first);
    assert.equal(budget.reserve('a', 3), undefined, 'a Project has half at most');
    const second = budget.reserve('b', 10);
    assert.ok(second);
    assert.equal(budget.reserve('c', 3), undefined, 'none left');
    first();
    first();
    assert.ok(budget.reserve('a', 10));
    assert.equal(budget.reserve('c', 1), undefined, 'given back once only');
});

test('a body that does not say its size counts as the largest', () => {
    assert.equal(declaredBytes('12'), 12);
    assert.equal(declaredBytes(undefined), MAIL_LIMITS.maxRequestBytes);
    assert.equal(declaredBytes('-1'), MAIL_LIMITS.maxRequestBytes);
});

test('large requests leave room for small ones', () => {
    const budget = mailBudget();
    assert.ok(budget.reserve('a', MAIL_LIMITS.maxRequestBytes));
    assert.ok(budget.reserve('b', MAIL_LIMITS.maxRequestBytes));
    assert.equal(budget.reserve('c', 1024 * 1024), undefined);
    assert.ok(budget.reserve('c', 2048), 'a sign-in code');
    assert.ok(budget.reserve('a', 2048), 'also of a Project that sends a large one');
});

test('a body is read as JSON up to its size and within its time', async () => {
    const of = (text: string) => new Response(text).body;
    assert.deepEqual(await readWithin(of('{"a":1}'), 7), { ok: true, value: { a: 1 } });
    assert.deepEqual(await readWithin(of('{"a":1}'), 6), { ok: false, error: 'too-large' });
    assert.deepEqual(await readWithin(of('no JSON'), 100), { ok: true, value: undefined });
    assert.deepEqual(await readWithin(null, 100), { ok: true, value: undefined });
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(new Uint8Array(1)), cancel: () => void (cancelled = true) });
    assert.deepEqual(await readWithin(endless, 100, 20), { ok: false, error: 'too-slow' });
    assert.ok(cancelled);
});
