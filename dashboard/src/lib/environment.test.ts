import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NO_ENVIRONMENT, environmentFieldsOf, environmentInput, environmentPatch, environmentSummary, environmentWanted, withEnvironment } from './environment';

const has = { secrets: ['API_KEY', 'DB_PASSWORD'], variables: { LOG_LEVEL: 'info', BASE_URL: 'https://x' } };

test('the fields start from what the definition has, Variables by name, and mean it again', () => {
    const fields = environmentFieldsOf(has);
    assert.deepEqual(fields.variables, [
        { name: 'BASE_URL', value: 'https://x' },
        { name: 'LOG_LEVEL', value: 'info' },
    ]);
    assert.deepEqual(environmentWanted(fields), has);
    assert.deepEqual(environmentWanted(NO_ENVIRONMENT), { secrets: [], variables: {} });
});

test('an empty row is left out, a name is trimmed, a value kept as typed', () => {
    const wanted = environmentWanted({ secrets: ['A'], variables: [{ name: '', value: '' }, { name: ' MODE ', value: ' two words ' }, { name: 'EMPTY', value: '' }] });
    assert.deepEqual(wanted, { secrets: ['A'], variables: { MODE: ' two words ', EMPTY: '' } });
});

test('what the API would refuse is said in the form', () => {
    const problem = (variables: { name: string; value: string }[], secrets: string[] = []) => environmentWanted({ secrets, variables });
    assert.equal(problem([{ name: '', value: 'x' }]), 'Give every Variable a name.');
    assert.match(String(problem([{ name: '1X', value: 'x' }])), /no Variable name/);
    assert.match(String(problem([{ name: 'A-B', value: 'x' }])), /no Variable name/);
    assert.match(String(problem([{ name: 'OUP_X', value: 'x' }])), /the platform's/);
    assert.match(String(problem([{ name: 'A', value: '1' }, { name: 'A', value: '2' }])), /twice/);
    assert.match(String(problem([{ name: 'API_KEY', value: 'x' }], ['API_KEY'])), /one of the two/);
});

test('a change holds only a list that differs, whatever its order; a new one only a list with entries', () => {
    assert.deepEqual(environmentPatch(has, { secrets: ['DB_PASSWORD', 'API_KEY'], variables: { BASE_URL: 'https://x', LOG_LEVEL: 'info' } }), {});
    assert.deepEqual(environmentPatch(has, { secrets: ['API_KEY'], variables: has.variables }), { secrets: ['API_KEY'] });
    assert.deepEqual(environmentPatch(has, { secrets: has.secrets, variables: {} }), { variables: {} });
    assert.deepEqual(environmentInput({ secrets: [], variables: {} }), {});
    assert.deepEqual(environmentInput({ secrets: ['A'], variables: { X: '1' } }), { secrets: ['A'], variables: { X: '1' } });
});

test('with the other fields: nothing changed only when neither did', () => {
    assert.equal(withEnvironment('Nothing is changed.', {}), 'Nothing is changed.');
    assert.deepEqual(withEnvironment('Nothing is changed.', { secrets: ['A'] }), { secrets: ['A'] });
    assert.deepEqual(withEnvironment({ replicas: 2 }, { variables: {} }), { replicas: 2, variables: {} });
    assert.deepEqual(withEnvironment({ replicas: 2 }, {}), { replicas: 2 });
});

test('a card says what the containers get, and which names the platform replaces', () => {
    assert.equal(environmentSummary({ secrets: [], variables: {} }), undefined);
    assert.equal(environmentSummary({ secrets: ['B', 'A'], variables: {} }), 'Secrets A, B');
    assert.equal(environmentSummary({ secrets: [], variables: { LONG: 'x'.repeat(41), FITS: 'y'.repeat(40) } }), `Variables FITS=${'y'.repeat(40)}, LONG=${'x'.repeat(40)}…`);
    assert.equal(
        environmentSummary({ secrets: ['A'], variables: { DATABASE_URL: 'x', MODE: 'test' }, overridden: ['DATABASE_URL'] }),
        "Secret A; Variables DATABASE_URL (replaced by the platform's)=x, MODE=test",
    );
});
