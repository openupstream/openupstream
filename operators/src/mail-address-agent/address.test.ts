import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mailAddressFile, mailAddressOf, nodeAddressesOf, parseMailAddress, rules } from './address.js';

const labels = { 'openupstream.io/mail-address': '203.0.113.5', 'openupstream.io/mail-hostname': 'out1.site1.oupmail.net' };
const mail = { address: '203.0.113.5', hostname: 'out1.site1.oupmail.net' };

test('the mail address comes from the labels and must be one of the node', () => {
    const own = nodeAddressesOf('[{"ifname":"lo","addr_info":[{"local":"127.0.0.1"}]},{"ifname":"eth0","addr_info":[{"local":"203.0.113.5"}]},{}]');
    assert.deepEqual(mailAddressOf(labels, own), { ok: true, value: mail });
    assert.equal(mailAddressOf(labels, new Set(['127.0.0.1'])).ok, false);
    assert.equal(mailAddressOf({ ...labels, 'openupstream.io/mail-hostname': 'node1' }, own).ok, false);
    assert.equal(mailAddressOf({}, own).ok, false);
});

test("only the senders' connections to port 25 get it, and the table is empty without any", () => {
    const written = rules(['10.42.0.7', '10.42.0.9'], mail.address);
    assert.match(written, /priority 90;/);
    assert.match(written, /ip saddr \{ 10\.42\.0\.7, 10\.42\.0\.9 \} tcp dport 25 snat to 203\.0\.113\.5\n/);
    assert.match(written, /^table ip openupstream-mail \{\}\ndelete table ip openupstream-mail\n/);
    assert.ok(!rules([], mail.address).includes('snat'));
    assert.ok(!rules(['10.42.0.7'], undefined).includes('snat'));
});

test('what connects to port 25 of the mail address reaches the sender that runs', () => {
    const written = rules(['10.42.0.7'], mail.address, '10.42.0.7');
    assert.match(written, /priority -110;/);
    assert.match(written, /ip daddr 203\.0\.113\.5 tcp dport 25 dnat to 10\.42\.0\.7:2525\n/);
    assert.ok(written.includes('snat to'));
    assert.ok(!rules(['10.42.0.7'], mail.address).includes('dnat'), 'none runs yet');
    assert.ok(!rules([], undefined, '10.42.0.7').includes('dnat'));
});

test('a sender reads back what the agent wrote, and nothing else', () => {
    assert.deepEqual(parseMailAddress(mailAddressFile(mail)), mail);
    assert.equal(parseMailAddress(''), undefined);
    assert.equal(parseMailAddress('203.0.113.5'), undefined);
});
