import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failureOf } from './answer.js';

const answered = (command: string, response: string) => failureOf({ message: response, command, response, responseCode: Number(response.slice(0, 3)) });

test('a 5xx about the message is a bounce, a 4xx is tried again, with the enhanced status', () => {
    assert.deepEqual(answered('RCPT TO', '550 5.1.1 no such user'), { result: 'bounced', scope: 'message', response: '550 5.1.1 no such user', code: 550, status: '5.1.1' });
    assert.deepEqual(answered('DATA', '554-5.7.1 spam'), { result: 'bounced', scope: 'message', response: '554-5.7.1 spam', code: 554, status: '5.7.1' });
    assert.deepEqual(answered('RCPT TO', '450 greylisted'), { result: 'deferred', scope: 'message', response: '450 greylisted', code: 450 });
    assert.equal(answered('RCPT TO', '550 4.1.1 odd').status, undefined, 'a status of another class says nothing');
});

test('what refuses us and not the message leaves the destination alone and bounces nothing', () => {
    for (const failure of [
        answered('CONN', '554 5.7.1 your address is blocked'),
        answered('EHLO', '550 no'),
        answered('MAIL FROM', '451 4.7.1 too much mail from you'),
        answered('RCPT TO', '421 4.7.0 closing'),
        failureOf({ message: 'Connection timeout', code: 'ETIMEDOUT', command: 'CONN' }),
        failureOf({ message: 'read ECONNRESET' }),
    ]) {
        assert.deepEqual([failure.result, failure.scope], ['deferred', 'destination'], failure.response);
    }
    assert.equal(answered('MAIL FROM', '421 enough on this connection').scope, 'connection');
});

test("a message above the server's announced size is a bounce", () => {
    const failure = failureOf({ message: 'Message size larger than allowed 10', code: 'EMESSAGE', command: 'MAIL FROM' });
    assert.deepEqual([failure.result, failure.status], ['bounced', '5.3.4']);
});
