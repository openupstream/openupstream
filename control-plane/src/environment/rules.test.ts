import { test } from 'node:test';
import assert from 'node:assert/strict';
import { environmentProblem } from './rules.js';

test('Secrets by name and Variables with values are a definition', () => {
    assert.equal(environmentProblem({}), undefined);
    assert.equal(environmentProblem({ secrets: ['STRIPE_KEY', 'DATABASE_URL'], variables: { LOG_LEVEL: 'info', _X1: '' } }), undefined);
});

test('a name is an environment variable name and not one of the platform’s', () => {
    assert.match(environmentProblem({ secrets: ['1ABC'] }) ?? '', /no environment variable name/);
    assert.match(environmentProblem({ variables: { 'A-B': 'x' } }) ?? '', /no environment variable name/);
    assert.match(environmentProblem({ secrets: ['OUP_KEYS_URL'] }) ?? '', /the platform's/);
    assert.match(environmentProblem({ variables: { OUP_ANYTHING: 'x' } }) ?? '', /the platform's/);
    // A database of the customer's own may keep its URL under this name; the platform's wins where it sets one.
    assert.equal(environmentProblem({ variables: { DATABASE_URL: 'postgres://elsewhere' } }), undefined);
});

test('a name is a Secret or a Variable, also against the list that is kept', () => {
    assert.match(environmentProblem({ secrets: ['A'], variables: { A: '1' } }) ?? '', /A is a Secret and a Variable/);
    assert.match(environmentProblem({ secrets: ['A'] }, { variables: { A: '1' } }) ?? '', /A is a Secret and a Variable/);
    assert.match(environmentProblem({ variables: { A: '1' } }, { secrets: ['A'] }) ?? '', /A is a Secret and a Variable/);
    assert.equal(environmentProblem({ secrets: ['A'], variables: {} }, { variables: { A: '1' } }), undefined, 'the given list replaces the kept one');
    assert.match(environmentProblem({ secrets: ['A', 'A'] }) ?? '', /named once/);
});

test('the lists and the values have limits', () => {
    const names = (count: number) => Array.from({ length: count }, (_, n) => `N${n}`);
    assert.equal(environmentProblem({ secrets: names(256) }), undefined);
    assert.match(environmentProblem({ secrets: names(257) }) ?? '', /at most 256 Secrets/);
    assert.match(environmentProblem({ variables: Object.fromEntries(names(257).map((name) => [name, 'x'])) }) ?? '', /at most 256 Variables/);
    assert.equal(environmentProblem({ variables: { A: 'x'.repeat(32 * 1024) } }), undefined);
    assert.match(environmentProblem({ variables: { A: 'x'.repeat(32 * 1024 + 1) } }) ?? '', /longer than 32768 bytes/);
    assert.match(environmentProblem({ variables: Object.fromEntries(names(9).map((name) => [name, 'x'.repeat(32 * 1024)])) }) ?? '', /more than 262144/);
});
