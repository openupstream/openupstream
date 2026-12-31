/**
 * The sender (ARCHITECTURE.md, "Mail"; decisions 248 and 249): leases
 * deliveries, makes them and reports what became of each. It keeps nothing
 * that matters: a lease it never reports on is leased again.
 *
 * Per destination at most 2 connections, 5 messages a second and 20
 * messages a connection; a destination that refuses connections or us gets
 * none for a minute, doubling up to 30.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { MAIL_BATCH, type MailLease, type MailOutcome, type MailPool } from '@openupstream/sdk';
import type { Result } from '../result.js';
import type { Failure } from './answer.js';
import type { MailQueue } from './control-plane.js';
import type { MailRoute, NoRoute } from './mx.js';
import type { Connect, Connection } from './smtp.js';

export interface SenderLimits {
    readonly connectionsPerDestination: number;
    readonly messagesPerConnection: number;
    /** Between two messages to one destination. */
    readonly gapMs: number;
    /** Leased ones that may wait for one destination; the rest go back to the queue. */
    readonly waitingPerDestination: number;
    readonly backoffMs: number;
    readonly maxBackoffMs: number;
    /** All destinations together. */
    readonly connections: number;
    /** Bytes of Messages in memory at once. */
    readonly contentBytes: number;
    readonly pollMs: number;
    /** A delivery not begun this long after its lease is given back: what is left of its five minutes must do for it. */
    readonly startWithinMs: number;
    /** Nor is a message sent later than this, when connecting took long. */
    readonly sendWithinMs: number;
}

export const SENDER_LIMITS: SenderLimits = {
    connectionsPerDestination: 2,
    messagesPerConnection: 20,
    gapMs: 200,
    waitingPerDestination: 20,
    backoffMs: 60_000,
    maxBackoffMs: 30 * 60_000,
    connections: 50,
    contentBytes: 200 * 1024 * 1024,
    pollMs: 1_000,
    startWithinMs: 100_000,
    sendWithinMs: 180_000,
};

export interface SenderParts {
    readonly pool: MailPool;
    readonly queue: MailQueue;
    readonly route: (domain: string) => Promise<Result<MailRoute, NoRoute>>;
    readonly connect: Connect;
    /** Whether mail would leave from the mail address now; nothing is leased or connected while it would not. */
    readonly ready: () => Promise<boolean>;
    readonly log: (entry: Record<string, unknown>) => void;
    readonly limits?: SenderLimits;
}

interface Job {
    readonly lease: MailLease;
    readonly leasedAt: number;
    readonly route: MailRoute;
}

interface Destination {
    readonly name: string;
    readonly waiting: Job[];
    connections: number;
    nextSendAt: number;
    closedUntil: number;
    backoffMs: number;
}

const BUSY_SECONDS = 10;
const LONG_AGO_MS = 60 * 60_000;

/** Spread out, so that what was given back together does not come back together. */
const spread = (seconds: number): number => Math.ceil(seconds * (1 + Math.random() / 2));

export interface Sender {
    /** Runs until `stop`, then ends what it has begun, gives back the rest and reports. */
    readonly run: (stop: AbortSignal) => Promise<void>;
}

export function mailSender({ pool, queue, route, connect, ready, log, limits = SENDER_LIMITS }: SenderParts): Sender {
    const destinations = new Map<string, Destination>();
    const reports: MailOutcome[] = [];
    /** Leased and not reported yet. */
    let held = 0;
    let connections = 0;
    let contentBytes = 0;
    let stopping = false;
    let failing: string | undefined;

    const report = (lease: MailLease, outcome: Omit<Extract<MailOutcome, { response: string }>, 'deliveryId' | 'leaseId'> | Omit<Extract<MailOutcome, { seconds: number }>, 'deliveryId' | 'leaseId'>): void => {
        reports.push({ deliveryId: lease.deliveryId, leaseId: lease.leaseId, ...outcome });
    };
    const giveBack = (lease: MailLease, seconds: number, refused = false): void =>
        report(lease, { result: 'postponed', seconds: Math.min(refused ? spread(seconds) : seconds, 3600), refused });
    const failed = (lease: MailLease, failure: Failure, host: string, encrypted?: boolean): void =>
        report(lease, {
            result: failure.result,
            response: failure.response,
            ...(failure.code === undefined ? {} : { code: failure.code }),
            ...(failure.status === undefined ? {} : { status: failure.status }),
            ...(host === '' ? {} : { host }),
            ...(encrypted === undefined ? {} : { encrypted }),
        });

    const destinationOf = (name: string): Destination => {
        const known = destinations.get(name);
        if (known !== undefined) {
            return known;
        }
        const added: Destination = { name, waiting: [], connections: 0, nextSendAt: 0, closedUntil: 0, backoffMs: 0 };
        destinations.set(name, added);
        return added;
    };

    /** Leaves the destination alone for a while; what waits for it goes back untried. */
    const backOff = (destination: Destination, failure: Failure): void => {
        // The second connection's failure is the first's over again.
        if (destination.closedUntil <= Date.now()) {
            destination.backoffMs = Math.min(Math.max(destination.backoffMs * 2, limits.backoffMs), limits.maxBackoffMs);
            destination.closedUntil = Date.now() + destination.backoffMs;
            log({ msg: 'destination refuses us; no connection for a while', destination: destination.name, seconds: destination.backoffMs / 1000, answer: failure.response.slice(0, 300) });
        }
        for (const job of destination.waiting.splice(0)) {
            giveBack(job.lease, (destination.closedUntil - Date.now()) / 1000, true);
        }
    };

    /** Waits for the destination's next turn. */
    const turn = async (destination: Destination): Promise<void> => {
        const at = Math.max(Date.now(), destination.nextSendAt);
        destination.nextSendAt = at + limits.gapMs;
        await sleep(at - Date.now());
    };

    const send = async (connection: Connection, job: Job): Promise<'sent' | 'given back' | Failure> => {
        const { lease } = job;
        const late = (): boolean => Date.now() - job.leasedAt > limits.sendWithinMs;
        while (contentBytes > 0 && contentBytes + lease.sizeBytes > limits.contentBytes && !late()) {
            await sleep(100);
        }
        contentBytes += lease.sizeBytes;
        try {
            const content = late() ? undefined : await queue.content(lease.messageId);
            if (content !== undefined && !content.ok && content.error.kind === 'status') {
                // Its bytes cannot be had: an attempt, so that it is given up in the end.
                report(lease, { result: 'deferred', response: 'the message could not be read from the queue' });
                return 'given back';
            }
            if (content === undefined || !content.ok || late()) {
                giveBack(lease, BUSY_SECONDS);
                return 'given back';
            }
            const sent = await connection.send({ from: lease.envelopeFrom, to: lease.recipient }, content.value);
            if (!sent.ok) {
                return sent.error;
            }
            report(lease, { result: 'delivered', response: sent.value, code: Number(sent.value.slice(0, 3)) || 250, host: connection.host.name, encrypted: connection.encrypted });
            return 'sent';
        } finally {
            contentBytes -= lease.sizeBytes;
        }
    };

    /** One connection's life: message after message while there are any it can take. */
    const deliver = async (destination: Destination): Promise<void> => {
        let connection: Connection | undefined;
        let sent = 0;
        const close = (): void => {
            connection?.close();
            connection = undefined;
            sent = 0;
        };
        for (let job = destination.waiting.shift(); job !== undefined; job = destination.waiting.shift()) {
            if (stopping || Date.now() - job.leasedAt > limits.startWithinMs) {
                giveBack(job.lease, 0);
                continue;
            }
            const { hosts } = job.route;
            // One provider's customers may have servers of their own there.
            if (connection !== undefined && (!connection.usable() || sent >= limits.messagesPerConnection || !hosts.some((host) => host.address === connection?.host.address))) {
                close();
            }
            await turn(destination);
            if (connection === undefined) {
                // Asked again: the address may have gone since the lease.
                if (!(await ready())) {
                    giveBack(job.lease, BUSY_SECONDS);
                    continue;
                }
                const opened = await connect(hosts);
                if (!opened.ok) {
                    failed(job.lease, opened.error, opened.error.host);
                    backOff(destination, opened.error);
                    continue;
                }
                connection = opened.value;
            }
            const outcome = await send(connection, job);
            if (outcome === 'given back') {
                continue;
            }
            if (outcome === 'sent' || outcome.scope === 'message') {
                sent += 1;
                destination.backoffMs = 0;
                if (outcome !== 'sent') {
                    failed(job.lease, outcome, connection.host.name, connection.encrypted);
                }
                continue;
            }
            if (outcome.scope === 'connection' && sent > 0) {
                // It had enough of this connection, not of us.
                close();
                destination.waiting.unshift(job);
                continue;
            }
            failed(job.lease, outcome, connection.host.name, connection.encrypted);
            backOff(destination, outcome);
            close();
        }
        close();
    };

    /** Opens connections where there is work and room, one destination after another. */
    const startConnections = (): void => {
        for (const destination of destinations.values()) {
            while (
                connections < limits.connections &&
                destination.connections < limits.connectionsPerDestination &&
                destination.waiting.length > destination.connections
            ) {
                connections += 1;
                destination.connections += 1;
                void deliver(destination).finally(() => {
                    connections -= 1;
                    destination.connections -= 1;
                    // To the end, so that the others have their turn at the room this leaves.
                    if (destinations.get(destination.name) === destination) {
                        destinations.delete(destination.name);
                        destinations.set(destination.name, destination);
                    }
                    startConnections();
                });
            }
        }
    };

    const take = async (lease: MailLease, leasedAt: number): Promise<void> => {
        const found = await route(lease.recipient.slice(lease.recipient.lastIndexOf('@') + 1).toLowerCase());
        if (!found.ok) {
            report(lease, { result: found.error.permanent ? 'bounced' : 'deferred', response: found.error.reason, ...(found.error.status === undefined ? {} : { status: found.error.status }) });
            return;
        }
        const destination = destinationOf(found.value.destination);
        const closedMs = destination.closedUntil - Date.now();
        if (closedMs > 0) {
            giveBack(lease, closedMs / 1000, true);
        } else if (destination.waiting.length >= limits.waitingPerDestination) {
            giveBack(lease, spread(BUSY_SECONDS));
        } else {
            destination.waiting.push({ lease, leasedAt, route: found.value });
            startConnections();
        }
    };

    /** Logs the first of a run of failures, and its end. */
    const noteCall = (problem: unknown): void => {
        const now = problem === undefined ? undefined : JSON.stringify(problem);
        if (now !== undefined && failing === undefined) {
            log({ msg: 'cannot reach the queue', error: problem });
        } else if (now === undefined && failing !== undefined) {
            log({ msg: 'reached the queue again' });
        }
        failing = now;
    };

    /** Reports in batches; what the control plane did not take stays. A batch it refuses is halved until the one at fault is found. */
    const sendReports = async (batch: readonly MailOutcome[]): Promise<boolean> => {
        const answer = await queue.report(batch);
        if (answer.ok) {
            held -= batch.length;
            return true;
        }
        if (answer.error.kind !== 'status' || answer.error.status !== 400) {
            noteCall(answer.error);
            reports.unshift(...batch);
            return false;
        }
        if (batch.length === 1) {
            log({ msg: 'the control plane refuses an outcome; dropped', outcome: batch[0], error: answer.error });
            held -= 1;
            return true;
        }
        const half = Math.ceil(batch.length / 2);
        const [first, second] = [batch.slice(0, half), batch.slice(half)];
        if (!(await sendReports(first))) {
            reports.push(...second);
            return false;
        }
        return sendReports(second);
    };
    const flush = async (): Promise<boolean> => {
        while (reports.length > 0) {
            if (!(await sendReports(reports.splice(0, MAIL_BATCH)))) {
                return false;
            }
        }
        return true;
    };

    const poll = async (): Promise<void> => {
        if (!(await flush())) {
            return;
        }
        const limit = MAIL_BATCH - held;
        if (limit < 1 || !(await ready())) {
            return;
        }
        const leasedAt = Date.now();
        const leases = await queue.lease({ pool, limit });
        noteCall(leases.ok ? undefined : leases.error);
        if (!leases.ok) {
            return;
        }
        held += leases.value.length;
        for (const lease of leases.value) {
            void take(lease, leasedAt);
        }
        for (const [name, destination] of destinations) {
            if (destination.connections === 0 && destination.waiting.length === 0 && destination.closedUntil < Date.now() - LONG_AGO_MS) {
                destinations.delete(name);
            }
        }
    };

    return {
        run: async (stop) => {
            while (!stop.aborted) {
                await poll();
                await sleep(limits.pollMs, undefined, { signal: stop }).catch(() => undefined);
            }
            stopping = true;
            // Each ends within its own timeouts; the pod's grace period is the limit for all.
            while (held > 0) {
                await flush();
                await sleep(Math.min(limits.pollMs, 200));
            }
        },
    };
}
