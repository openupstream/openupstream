/** What comes back to port 25, over real SMTP on loopback. */
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { type AddressInfo, type Socket, connect } from 'node:net';
import type { MailReturn } from '@openupstream/sdk';
import { err, ok } from '../result.js';
import { type ListenerSettings, returnsListener } from './listener.js';
import { readReport } from './report.js';

const ID = '0b7c3f1e-2d4a-4c8b-9e6f-666666666661';
const LOCAL = `b-${ID}.${'a'.repeat(24)}`;
const TAG = `${ID}.${'b'.repeat(24)}`;
const closing: (() => unknown)[] = [];
afterEach(async () => {
    await Promise.all(closing.splice(0).map((close) => close()));
});

async function start(settings: Partial<ListenerSettings> = {}): Promise<{ readonly port: number; readonly got: MailReturn[]; readonly logged: Record<string, unknown>[] }> {
    const got: MailReturn[] = [];
    const logged: Record<string, unknown>[] = [];
    const listener = returnsListener({
        name: 'out1.test',
        returned: async (report) => {
            got.push(report);
            return ok(true);
        },
        log: (entry) => void logged.push(entry),
        ...settings,
    });
    await listener.listen(0, '127.0.0.1');
    closing.push(listener.close);
    return { port: (listener.server.address() as AddressInfo).port, got, logged };
}

/** Says each line once the answer to the one before is complete; answers all codes. */
function talk(port: number, lines: readonly string[]): Promise<string[]> {
    return new Promise((resolve, reject) => {
        const socket: Socket = connect(port, '127.0.0.1');
        closing.push(() => socket.destroy());
        const answers: string[] = [];
        let buffer = '';
        socket.on('data', (chunk) => {
            buffer += chunk.toString();
            for (let end = buffer.indexOf('\r\n'); end !== -1; end = buffer.indexOf('\r\n')) {
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 2);
                if (/^\d{3} /.test(line)) {
                    answers.push(line);
                    const next = lines[answers.length - 1];
                    if (next === undefined) {
                        socket.end();
                        resolve(answers);
                    } else {
                        socket.write(`${next}\r\n`);
                    }
                }
            }
        });
        socket.once('close', () => resolve(answers));
        socket.once('error', reject);
    });
}
const mail = (port: number, to: string, content: readonly string[]) => talk(port, ['EHLO mx.example', 'MAIL FROM:<>', `RCPT TO:<${to}>`, 'DATA', [...content, '.'].join('\r\n'), 'QUIT']);
const codes = (answers: readonly string[]) => answers.map((answer) => answer.slice(0, 3));

const report = (type: string, ...parts: readonly (readonly string[])[]) => [
    'From: Mailer <mailer-daemon@mx.example>',
    'Subject: Report',
    'MIME-Version: 1.0',
    `Content-Type: multipart/report; report-type=${type};`,
    ' boundary="=_B"',
    '',
    ...parts.flatMap((part) => ['--=_B', ...part]),
    '--=_B--',
];
const human = ['Content-Type: text/plain; charset=utf-8', '', 'Could not be delivered.', ''];
const status = (...recipient: readonly string[]) => ['Content-Type: message/delivery-status', '', 'Reporting-MTA: dns; mx.example', '', 'Final-Recipient: rfc822; ada@a.example', ...recipient, ''];
const original = ['Subject: Hi', 'X-Oup-Message:', ` ${TAG}`, '', 'secret'];

test('a bounce notice is handed over with its code, answer and server', async () => {
    const { port, got } = await start();
    const answers = await mail(port, `${LOCAL}@bounce.shop.example`, report('delivery-status', human, status('Action: failed', 'Status: 5.1.1 (bad mailbox)', 'Remote-MTA: dns; mx2.example', 'Diagnostic-Code: smtp; 550 5.1.1', '  no such user'), ['Content-Type: message/rfc822', '', ...original]));
    assert.deepEqual(codes(answers), ['220', '250', '250', '250', '354', '250', '221']);
    assert.deepEqual(got, [{ kind: 'bounce', address: LOCAL, status: '5.1.1', response: '550 5.1.1 no such user', host: 'mx2.example' }]);
});

test('a notice of a delay or a delivery, an answer from a person and garbage are taken and dropped', async () => {
    const { port, got, logged } = await start();
    for (const content of [
        report('delivery-status', human, status('Action: delayed', 'Status: 4.4.1')),
        report('delivery-status', human, status('Action: delivered', 'Status: 2.0.0')),
        ['Subject: Out of office', 'Auto-Submitted: auto-replied', '', 'Back on Monday.'],
        ['\u0000\u0001', 'Content-Type: multipart/report; boundary=', '', '--'],
        [''],
    ]) {
        assert.equal(codes(await mail(port, `${LOCAL}@bounce.test`, content))[5], '250');
    }
    assert.deepEqual(got, []);
    assert.equal(logged.length, 5);
});

test('a complaint names its delivery, its Message and its recipient where the report has them', async () => {
    const { port, got } = await start();
    const feedback = (...fields: readonly string[]) => ['Content-Type: message/feedback-report', '', ...fields, ''];
    // Inline, as an attachment, and its headers only.
    for (const returned of [['Content-Type: message/rfc822', 'Content-Disposition: inline'], ['Content-Type: message/rfc822'], ['Content-Type: text/rfc822-headers']]) {
        await mail(port, 'FBL@bounce.test', report('feedback-report', human, feedback('Feedback-Type: abuse', 'Original-Rcpt-To: <ada@a.example>'), [...returned, '', ...original]));
    }
    assert.deepEqual(got.splice(0), Array.from({ length: 3 }, () => ({ kind: 'complaint', recipients: ['ada@a.example'], message: TAG })));
    await mail(port, 'fbl@bounce.test', report('feedback-report', human, feedback('Feedback-Type: abuse', `Original-Mail-From: <${LOCAL}@bounce.test>`), ['Content-Type: message/rfc822', '', ...original]));
    await mail(port, 'fbl@bounce.test', report('feedback-report', human, feedback('Feedback-Type: fraud'), ['Content-Type: message/rfc822', '', `Return-Path: <${LOCAL}@bounce.test>`, 'Subject: Hi', '', 'x']));
    assert.deepEqual(got.splice(0), [{ kind: 'complaint', recipients: [], address: LOCAL, message: TAG }, { kind: 'complaint', recipients: [], address: LOCAL }]);
    await mail(port, 'fbl@bounce.test', report('feedback-report', human, feedback('Feedback-Type: not-spam'), ['Content-Type: message/rfc822', '', ...original]));
    await mail(port, 'fbl@bounce.test', report('feedback-report', human, feedback('Feedback-Type: auth-failure'), ['Content-Type: message/rfc822', '', ...original]));
    assert.deepEqual(got, []);
});

test('it relays nothing: any other mailbox is refused before the message', async () => {
    const { port, got } = await start();
    for (const to of ['ada@a.example', 'postmaster@bounce.test', `b-${ID}@bounce.test`, `${LOCAL}0@bounce.test`]) {
        assert.deepEqual(codes(await talk(port, ['EHLO x', 'MAIL FROM:<>', `RCPT TO:<${to}>`, 'DATA', 'QUIT'])).slice(3, 5), ['550', '503'], to);
    }
    assert.deepEqual(codes(await talk(port, ['EHLO x', 'MAIL FROM:<>', `RCPT TO:<${LOCAL}@b.test>`, `RCPT TO:<${LOCAL}@b.test>`, 'RCPT TO:<fbl@b.test>', 'QUIT'])).slice(3, 6), ['250', '452', '452']);
    assert.deepEqual(got, []);
});

test('a control plane that cannot be reached makes the server try again; one that refuses the report does not', async () => {
    const notice = report('delivery-status', human, status('Action: failed', 'Status: 5.1.1'));
    const down = await start({ returned: async () => err({ kind: 'unreachable', message: 'refused' }) });
    assert.equal(codes(await mail(down.port, `${LOCAL}@b.test`, notice))[5], '451');
    const refusing = await start({ returned: async () => err({ kind: 'status', status: 400, body: 'no' }) });
    assert.equal(codes(await mail(refusing.port, `${LOCAL}@b.test`, notice))[5], '250');
});

test('a message over the limit is refused, and so is one connection too many from an address', async () => {
    const { port, got } = await start({ maxBytes: 2_000, connectionsPerAddress: 2 });
    assert.equal(codes(await mail(port, `${LOCAL}@b.test`, ['Subject: x', '', ...Array.from({ length: 100 }, () => 'x'.repeat(70))]))[5], '552');
    assert.deepEqual(got, []);
    // The one above has closed, so two are free, however often one is refused.
    const held = await Promise.all([0, 1].map(() => new Promise<Socket>((resolve) => {
        const socket = connect(port, '127.0.0.1');
        closing.push(() => socket.destroy());
        socket.once('data', () => resolve(socket));
    })));
    assert.deepEqual(codes(await talk(port, ['EHLO x'])), ['421']);
    assert.deepEqual(codes(await talk(port, ['EHLO x'])), ['421']);
    await new Promise<void>((resolve) => {
        held[0]?.once('close', () => setTimeout(resolve, 50));
        held[0]?.end('QUIT\r\n');
    });
    assert.deepEqual(codes(await talk(port, ['QUIT'])), ['220', '221']);
});

test('a megabyte of spaces in an address is read at once', async () => {
    const report = ['Content-Type: multipart/report; boundary=x', '', '--x', 'Content-Type: message/feedback-report', '', 'Feedback-Type: abuse', `Original-Mail-From: a${' '.repeat(900_000)}b`, 'Original-Rcpt-To: rfc822; <ada@a.example>', '', '--x--', ''].join('\r\n');
    const started = performance.now();
    assert.deepEqual(await readReport('fbl', Buffer.from(report)), { kind: 'complaint', recipients: ['ada@a.example'] });
    assert.ok(performance.now() - started < 2_000);
});
