import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MailBounceKind } from '@openupstream/sdk';
import { bounceKind } from './bounce.js';

const CASES: readonly (readonly [MailBounceKind, number | undefined, string | undefined, string])[] = [
    ['address', 550, '5.1.1', '550-5.1.1 The email account that you tried to reach does not exist.'],
    ['address', undefined, '5.1.2', 'the domain exmaple.example does not exist'],
    ['address', 550, '5.2.1', '550 5.2.1 The email account that you tried to reach is inactive'],
    ['address', 550, undefined, '550 No such user here'],
    ['address', 550, undefined, '550 <ada@a.example>: Recipient address rejected: User unknown'],
    ['address', 550, undefined, '550 mailbox ada@a.example does not exist'],
    ['address', 550, '5.1.0', '550 5.1.0 unknown recipient'],
    ['undeliverable', 552, '5.2.2', '552 5.2.2 The recipient is over quota'],
    ['undeliverable', 552, '5.3.4', '552 5.3.4 message size exceeds'],
    ['undeliverable', 550, undefined, '550 mailbox full'],
    ['undeliverable', 554, undefined, '554 Transaction failed'],
    ['undeliverable', 554, '5.4.4', 'the mail servers of a.example are at private addresses'],
    ['refused', 550, '5.7.1', '550 5.7.1 Message rejected due to its content'],
    ['refused', 554, undefined, '554 Service unavailable; Client host [203.0.113.5] blocked using zen.spamhaus.org'],
    // Not the recipient's fault, whatever the code says.
    ['refused', 550, '5.1.1', '550 5.1.1 Your address is on our block list'],
    ['refused', 550, '5.1.8', "550 5.1.8 Sender's domain does not exist"],
    ['expired', 451, '4.7.1', '451 4.7.1 Greylisted'],
    ['expired', undefined, '4.4.7', 'delivery time expired'],
];

for (const [kind, code, status, response] of CASES) {
    test(`${kind}: ${response}`, () => assert.equal(bounceKind({ code, status, response }), kind));
}
