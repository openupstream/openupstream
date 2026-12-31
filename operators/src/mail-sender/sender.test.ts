/** The sender against a queue in memory and real SMTP servers on loopback. */
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { type AddressInfo, type Server, createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { MailLease, MailOutcome } from '@openupstream/sdk';
import { SMTPServer, type SMTPServerOptions } from 'smtp-server';
import { err, ok } from '../result.js';
import type { MailQueue } from './control-plane.js';
import { SENDER_LIMITS, type SenderLimits, mailSender } from './sender.js';
import { smtpConnect } from './smtp.js';

const FAST: SenderLimits = { ...SENDER_LIMITS, pollMs: 10, gapMs: 0, backoffMs: 400 };
const CONTENT = Buffer.from('Subject: hi\r\n\r\n.dot\r\nbye\r\n');
const closing: (() => void)[] = [];
afterEach(() => closing.splice(0).forEach((close) => close()));

interface Received {
    readonly from: string;
    readonly to: string;
    readonly content: string;
    readonly secure: boolean;
    readonly greeting: string;
    readonly connection: string;
    readonly at: number;
}
const answer = (responseCode: number, text: string) => Object.assign(new Error(text), { responseCode });

/** A recipient's mail server that keeps what it takes. */
async function sink(options: SMTPServerOptions = {}): Promise<{ readonly port: number; readonly received: Received[]; readonly connections: () => number }> {
    const received: Received[] = [];
    let open = 0;
    let most = 0;
    const server = new SMTPServer({
        disabledCommands: ['AUTH'],
        onConnect: (_, done) => {
            most = Math.max(most, (open += 1));
            done();
        },
        onClose: () => void (open -= 1),
        onData: (stream, session, done) => {
            const chunks: Buffer[] = [];
            stream.on('data', (chunk: Buffer) => chunks.push(chunk));
            stream.on('end', () => {
                received.push({
                    from: session.envelope.mailFrom === false ? '' : session.envelope.mailFrom.address,
                    to: session.envelope.rcptTo.map((to) => to.address).join(),
                    content: Buffer.concat(chunks).toString('utf8'),
                    secure: session.secure,
                    greeting: session.hostNameAppearsAs,
                    connection: session.id,
                    at: Date.now(),
                });
                done();
            });
        },
        ...options,
    });
    server.on('error', () => undefined);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closing.push(() => server.close());
    return { port: (server.server.address() as AddressInfo).port, received, connections: () => most };
}

/** Sends to the recipients through one server and answers the outcomes, one per recipient unless `until` says otherwise. */
async function deliver(
    recipients: readonly string[],
    port: number,
    { limits = FAST, until, queue: changed = {}, ready = async () => true }: { limits?: SenderLimits; ready?: () => Promise<boolean>; until?: (outcomes: readonly MailOutcome[]) => boolean; queue?: Partial<MailQueue> } = {},
): Promise<MailOutcome[]> {
    const waiting = recipients.map(
        (recipient, n): MailLease => ({
            deliveryId: `d${n}`,
            leaseId: `l${n}`,
            messageId: `m${n}`,
            recipient,
            envelopeFrom: `b-d${n}@bounce.test`,
            sizeBytes: CONTENT.length,
            attempt: 1,
        }),
    );
    const outcomes: MailOutcome[] = [];
    const queue: MailQueue = {
        lease: async ({ limit }) => ok(waiting.splice(0, limit)),
        content: async () => ok(CONTENT),
        report: async (batch) => {
            outcomes.push(...batch);
            return ok(undefined);
        },
        ...changed,
    };
    const stop = new AbortController();
    const running = mailSender({
        pool: 'main',
        queue,
        route: async (domain) =>
            domain === 'nowhere.test' ? err({ permanent: true, reason: 'no mail' }) : ok({ destination: 'dest.test', hosts: [{ name: 'mx.dest.test', address: '127.0.0.1' }] }),
        connect: smtpConnect({ name: () => 'out1.test.example', port }),
        ready,
        log: () => undefined,
        limits,
    }).run(stop.signal);
    for (const deadline = Date.now() + 10_000; !(until?.(outcomes) ?? outcomes.length >= recipients.length); await sleep(5)) {
        assert.ok(Date.now() < deadline, `outcomes so far: ${JSON.stringify(outcomes)}`);
    }
    stop.abort();
    await running;
    return outcomes;
}
const results = (outcomes: readonly MailOutcome[]) => Object.fromEntries(outcomes.map((outcome) => [outcome.deliveryId, outcome.result]));

test('a message arrives as it is, encrypted, with our greeting name and envelope sender', async () => {
    const server = await sink();
    const [outcome] = await deliver(['ada@a.test'], server.port);
    const [mail] = server.received;
    assert.deepEqual(
        [mail?.from, mail?.to, mail?.content, mail?.secure, mail?.greeting],
        ['b-d0@bounce.test', 'ada@a.test', CONTENT.toString(), true, 'out1.test.example'],
    );
    assert.ok(outcome?.result === 'delivered');
    assert.deepEqual([outcome.code, outcome.host, outcome.encrypted], [250, 'mx.dest.test', true]);
    assert.match(outcome.response, /^250 /);
});

test('a server without STARTTLS, or whose TLS fails, gets it unencrypted, and the outcome says so', async () => {
    const plain = await sink({ disabledCommands: ['AUTH', 'STARTTLS'] });
    const broken = await sink({ maxVersion: 'TLSv1.1', minVersion: 'TLSv1' });
    for (const server of [plain, broken]) {
        const [outcome] = await deliver(['ada@a.test'], server.port);
        assert.ok(outcome?.result === 'delivered', JSON.stringify(outcome));
        assert.equal(outcome.encrypted, false);
        assert.equal(server.received[0]?.secure, false);
    }
});

test('one refused recipient neither ends the connection nor touches the others', async () => {
    const server = await sink({
        onRcptTo: ({ address }, _, done) =>
            done(address.startsWith('gone') ? answer(550, '5.1.1 no such user') : address.startsWith('later') ? answer(451, '4.7.1 greylisted') : null),
    });
    const outcomes = await deliver(['gone@a.test', 'later@a.test', 'ada@a.test', 'x@nowhere.test'], server.port, { limits: { ...FAST, connectionsPerDestination: 1 } });
    assert.deepEqual(results(outcomes), { d0: 'bounced', d1: 'deferred', d2: 'delivered', d3: 'bounced' });
    const gone = outcomes.find((outcome) => outcome.deliveryId === 'd0');
    assert.ok(gone?.result === 'bounced');
    assert.deepEqual([gone.code, gone.status], [550, '5.1.1']);
    assert.equal(server.received.length, 1);
});

test('a burst to one destination uses two connections, at the pace set, and 20 messages each at most', async () => {
    const server = await sink();
    const recipients = Array.from({ length: 45 }, (_, n) => `r${n}@a.test`);
    const started = Date.now();
    await deliver(recipients, server.port, { limits: { ...FAST, gapMs: 10, waitingPerDestination: 100 } });
    assert.ok(Date.now() - started >= 440, 'not faster than one per 10 ms');
    assert.equal(server.received.length, 45);
    assert.equal(server.connections(), 2);
    const connections = [...new Set(server.received.map((mail) => mail.connection))];
    assert.ok(connections.length >= 3 && connections.every((id) => server.received.filter((mail) => mail.connection === id).length <= 20));
});

test('what does not fit in the wait for a destination goes back to the queue', async () => {
    const server = await sink({ onRcptTo: (_, __, done) => void setTimeout(() => done(), 50) });
    const outcomes = await deliver(Array.from({ length: 30 }, (_, n) => `r${n}@a.test`), server.port, { limits: { ...FAST, waitingPerDestination: 5 } });
    const back = outcomes.filter((outcome) => outcome.result === 'postponed');
    assert.ok(back.length >= 20 && back.every((outcome) => outcome.result === 'postponed' && !outcome.refused && outcome.seconds >= 10));
    assert.equal(server.received.length, 30 - back.length);
});

test('a destination that refuses us is left alone: one attempt counts, the rest goes back untried', async () => {
    let connections = 0;
    const server = await sink({
        onConnect: (_, done) => {
            connections += 1;
            done(answer(554, '5.7.1 blocked'));
        },
    });
    const outcomes = await deliver(Array.from({ length: 10 }, (_, n) => `r${n}@a.test`), server.port);
    const deferred = outcomes.filter((outcome) => outcome.result === 'deferred');
    assert.ok(deferred.length >= 1 && deferred.length <= 2, `${deferred.length}`);
    assert.ok(deferred.every((outcome) => outcome.result === 'deferred' && outcome.code === 554), JSON.stringify(deferred));
    assert.equal(outcomes.filter((outcome) => outcome.result === 'postponed' && outcome.refused).length, 10 - deferred.length);
    assert.ok(connections <= 2);
});

test('a server that ends each connection after a few messages still gets them all', async () => {
    const counts = new Map<string, number>();
    const server = await sink({
        onMailFrom: (_, session, done) => {
            const count = (counts.get(session.id) ?? 0) + 1;
            counts.set(session.id, count);
            done(count > 3 ? answer(421, '4.7.0 too many messages on this connection') : null);
        },
    });
    const outcomes = await deliver(Array.from({ length: 10 }, (_, n) => `r${n}@a.test`), server.port);
    assert.ok(outcomes.every((outcome) => outcome.result === 'delivered'), JSON.stringify(results(outcomes)));
});

test('a server that hangs up in the middle of a message is a deferral, never a bounce', async () => {
    const server: Server = createServer((socket) => {
        socket.on('error', () => undefined);
        socket.write('220 hi\r\n');
        socket.on('data', (data) => {
            const line = data.toString();
            if (line.startsWith('EHLO')) {
                socket.write('250 hi\r\n');
            } else if (line.startsWith('DATA')) {
                socket.write('354 go\r\n');
            } else if (/^(MAIL|RCPT)/.test(line)) {
                socket.write('250 ok\r\n');
            } else {
                socket.destroy();
            }
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closing.push(() => server.close());
    const [outcome] = await deliver(['ada@a.test'], (server.address() as AddressInfo).port);
    assert.equal(outcome?.result, 'deferred');
});

test('outcomes are reported until the control plane takes them, and one it refuses does not hold up the rest', async () => {
    const server = await sink();
    const taken: MailOutcome[] = [];
    let calls = 0;
    await deliver(['a@a.test', 'b@a.test', 'c@a.test'], server.port, {
        until: () => taken.length === 2,
        queue: {
            report: async (batch) => {
                calls += 1;
                if (calls < 4) {
                    return err({ kind: 'unreachable', message: 'down' });
                }
                if (batch.some((outcome) => outcome.deliveryId === 'd1')) {
                    return err({ kind: 'status', status: 400, body: 'no' });
                }
                taken.push(...batch);
                return ok(undefined);
            },
        },
    });
    assert.deepEqual(taken.map((outcome) => outcome.deliveryId).sort(), ['d0', 'd2']);
    assert.equal(server.received.length, 3, 'sent once each');
});

test('a lease too old to finish in time is not begun', async () => {
    const server = await sink();
    const outcomes = await deliver(['a@a.test'], server.port, { limits: { ...FAST, startWithinMs: -1 } });
    assert.deepEqual(outcomes, [{ deliveryId: 'd0', leaseId: 'l0', result: 'postponed', seconds: 0, refused: false }]);
    assert.equal(server.received.length, 0);
});

test('a message the queue cannot hand out uses up an attempt; one it could not be asked for does not', async () => {
    const server = await sink();
    const unreadable = await deliver(['a@a.test'], server.port, { queue: { content: async () => err({ kind: 'status', status: 500, body: '' }) } });
    assert.equal(unreadable[0]?.result, 'deferred');
    const away = await deliver(['a@a.test'], server.port, { queue: { content: async () => err({ kind: 'unreachable', message: 'down' }) } });
    assert.equal(away[0]?.result, 'postponed');
    assert.equal(server.received.length, 0);
});

test('an address that cannot be sent to is a bounce of its own and holds up nobody else', async () => {
    const server = await sink();
    const outcomes = await deliver(['a<b@a.test', 'ada@a.test'], server.port, { limits: { ...FAST, connectionsPerDestination: 1 } });
    assert.deepEqual(results(outcomes), { d0: 'bounced', d1: 'delivered' });
});

test('what is leased already is not sent once the mail address is gone', async () => {
    const server = await sink();
    let asked = 0;
    const outcomes = await deliver(['ada@a.test'], server.port, { ready: async () => (asked += 1) === 1 });
    assert.deepEqual(results(outcomes), { d0: 'postponed' });
    assert.equal(server.received.length, 0);
});
