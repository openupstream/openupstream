import assert from 'node:assert/strict';
import { test } from 'node:test';
import { choiceOf, madeFirst, namedInput, namedPatch, namedProblem, namedSummary, preDeployInput, preDeployPatch, preDeploySummary, withChanges, withChoice } from './named-databases';

const main = { name: 'main', access: 'own' as const };
const audit = { name: 'audit', access: 'owner' as const };

test('a Database is chosen, changed where it stands and taken out', () => {
    assert.equal(choiceOf([main], 'main'), 'own');
    assert.equal(choiceOf([main], 'audit'), '');
    assert.deepEqual(withChoice([main], 'audit', 'owner'), [main, audit], 'a new one goes to the end');
    assert.deepEqual(withChoice([main, audit], 'main', 'owner'), [{ name: 'main', access: 'owner' }, audit], 'a changed one keeps its place');
    assert.deepEqual(withChoice([main, audit], 'main', ''), [audit]);
    assert.deepEqual(madeFirst([main, audit], 'audit'), [audit, main]);
});

test('the list is sent only when it differs, order included', () => {
    assert.deepEqual(namedPatch([main, audit], [main, audit]), {});
    assert.deepEqual(namedPatch([main, audit], [audit, main]), { databases: [audit, main] }, 'the first one is the one DATABASE_URL points at');
    assert.deepEqual(namedPatch([main], [{ name: 'main', access: 'owner' }]), { databases: [{ name: 'main', access: 'owner' }] });
    assert.deepEqual(namedPatch([main], []), { databases: [] }, 'none is said, not left out');
    assert.deepEqual(namedInput([]), {});
    assert.deepEqual(namedInput([main]), { databases: [main] });
});

test('a name too long for a role of its own is said before the API refuses it', () => {
    const long = 'a'.repeat(60);
    assert.match(namedProblem(long, [main]) ?? '', /more than 59 characters/);
    assert.equal(namedProblem(long, [audit]), undefined, 'as the owner it needs no role');
    assert.equal(namedProblem('a'.repeat(59), [main]), undefined);
    assert.match(namedProblem('api', Array.from({ length: 17 }, (_, at) => ({ name: `d${at}`, access: 'own' as const }))) ?? '', /At most 16/);
});

test('a card says which Databases and which pre-deploy Job', () => {
    assert.equal(namedSummary([]), undefined);
    assert.equal(namedSummary([main]), 'Database main (with a role of its own)');
    assert.equal(namedSummary([main, audit]), 'Databases main (with a role of its own), audit (as its owner)');
    const jobs = [{ id: 'j1', name: 'migrate' }];
    assert.equal(preDeploySummary({ preDeployJobId: null, preDeploy: null }, jobs), undefined);
    assert.equal(preDeploySummary({ preDeployJobId: 'j1', preDeploy: null }, jobs), 'Pre-deploy Job migrate');
    assert.equal(preDeploySummary({ preDeployJobId: 'j1', preDeploy: { state: 'failed' } }, jobs), 'Pre-deploy Job migrate, its run for the latest deploy failed');
    assert.equal(preDeploySummary({ preDeployJobId: 'j1', preDeploy: { state: 'pending' } }, jobs), 'Pre-deploy Job migrate, its run for the latest deploy is waiting to start');
});

test('the pre-deploy Job is sent only when it differs, and null takes it away', () => {
    assert.deepEqual(preDeployPatch('j1', 'j1'), {});
    assert.deepEqual(preDeployPatch(null, 'j1'), { preDeployJobId: 'j1' });
    assert.deepEqual(preDeployPatch('j1', null), { preDeployJobId: null });
    assert.deepEqual(preDeployInput(null), {});
    assert.deepEqual(preDeployInput('j1'), { preDeployJobId: 'j1' });
});

test('"nothing is changed" stays only when nothing further is', () => {
    assert.equal(withChanges('Nothing is changed.', {}), 'Nothing is changed.');
    assert.deepEqual(withChanges('Nothing is changed.', { databases: [main] }), { databases: [main] });
    assert.deepEqual(withChanges({ replicas: 2 }, { preDeployJobId: null }), { replicas: 2, preDeployJobId: null });
});
