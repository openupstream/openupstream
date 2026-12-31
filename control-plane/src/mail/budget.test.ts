import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAIL_LIMITS } from '@openupstream/sdk';
import { declaredBytes, mailBudget } from './budget.js';

test('room is reserved per Project and in all, and given back once', () => {
    const budget = mailBudget(20, 10);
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
