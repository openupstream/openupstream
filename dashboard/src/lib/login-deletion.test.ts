import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deletionBlockers, deletionRefusal } from './login-deletion';

const me = 'usr_me';
const account = (id: string) => ({ id, name: id });

test('an Account the person owns alone with another Member or a Project holds the deletion back', () => {
    const owned = [
        { account: account('team'), members: [{ authSubject: me, role: 'owner' as const }, { authSubject: 'usr_dev', role: 'developer' as const }] },
        { account: account('solo-with-project'), members: [{ authSubject: me, role: 'owner' as const }] },
        { account: account('solo-empty'), members: [{ authSubject: me, role: 'owner' as const }] },
        { account: account('shared-owner'), members: [{ authSubject: me, role: 'owner' as const }, { authSubject: 'usr_other', role: 'owner' as const }] },
    ];
    assert.deepEqual(deletionBlockers(me, owned, [{ accountId: 'solo-with-project' }, { accountId: 'shared-owner' }]), [account('team'), account('solo-with-project')]);
});

test('nothing holds the deletion back without owned Accounts', () => {
    assert.deepEqual(deletionBlockers(me, [], [{ accountId: 'elsewhere' }]), []);
});

test("madAuth's refusals in words, and its own message for anything else", () => {
    assert.match(deletionRefusal('code_required', ''), /authenticator app/);
    assert.match(deletionRefusal('code_invalid', ''), /not right/);
    assert.match(deletionRefusal('reauth_required', ''), /two minutes/);
    assert.match(deletionRefusal('own_admin_role', ''), /Another admin/);
    assert.equal(deletionRefusal('network', 'The network failed.'), 'The network failed.');
});
