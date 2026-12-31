/**
 * The sender's own mail server (ARCHITECTURE.md, "Mail"; decisions 250 and
 * 263): port 25 of the mail address, which the mail address agent leads to
 * this pod. It takes bounce notices to a delivery's envelope sender and
 * complaint reports to `fbl@`, at any domain, since customers' bounce
 * subdomains point here; it relays nothing and never answers by mail.
 *
 * No STARTTLS: there is no certificate a sending server would trust more
 * than none.
 */
import type { Server } from 'node:net';
import type { MailReturn } from '@openupstream/sdk';
import { SMTPServer } from 'smtp-server';
import type { FetchRowsError } from '../control-plane.js';
import type { Result } from '../result.js';
import { BOUNCE_LOCAL, COMPLAINT_LOCAL, readReport } from './report.js';

export interface ListenerSettings {
    /** The greeting name. */
    readonly name: string;
    /** Hands a report to the control plane; whether it named a delivery of ours. */
    readonly returned: (returned: MailReturn) => Promise<Result<boolean, FetchRowsError>>;
    readonly log: (entry: Record<string, unknown>) => void;
    readonly maxBytes?: number;
    readonly connectionsPerAddress?: number;
    readonly timeoutMs?: number;
}

const MAX_BYTES = 1024 * 1024;
const CONNECTIONS = 100;
const CONNECTIONS_PER_ADDRESS = 10;
/** Of silence, before a connection is closed. */
const TIMEOUT_MS = 60_000;

const refusal = (responseCode: number, message: string): Error => Object.assign(new Error(message), { responseCode });

/** The server, not listening yet. */
export function returnsListener({ name, returned, log, maxBytes = MAX_BYTES, connectionsPerAddress = CONNECTIONS_PER_ADDRESS, timeoutMs = TIMEOUT_MS }: ListenerSettings): {
    readonly listen: (port: number, host?: string) => Promise<void>;
    readonly server: Server;
    readonly close: () => Promise<void>;
} {
    const open = new Map<string, number>();
    const counted = new Set<string>();
    const smtp = new SMTPServer({
        name,
        banner: 'bounces and complaints only',
        disabledCommands: ['AUTH', 'STARTTLS'],
        disableReverseLookup: true,
        logger: false,
        size: maxBytes,
        maxClients: CONNECTIONS,
        socketTimeout: timeoutMs,
        closeTimeout: 5_000,
        onConnect: (session, done) => {
            const now = open.get(session.remoteAddress) ?? 0;
            if (now >= connectionsPerAddress) {
                return done(refusal(421, 'too many connections from your address'));
            }
            open.set(session.remoteAddress, now + 1);
            counted.add(session.id);
            done();
        },
        onClose: (session) => {
            // A refused connection was not counted.
            if (counted.delete(session.id)) {
                const left = (open.get(session.remoteAddress) ?? 1) - 1;
                if (left > 0) {
                    open.set(session.remoteAddress, left);
                } else {
                    open.delete(session.remoteAddress);
                }
            }
        },
        onRcptTo: ({ address }, session, done) => {
            const local = address.slice(0, address.lastIndexOf('@'));
            if (!BOUNCE_LOCAL.test(local) && local.toLowerCase() !== COMPLAINT_LOCAL) {
                return done(refusal(550, 'no such mailbox; this server takes bounces and complaints only'));
            }
            // A report is about one recipient, and goes to one of our addresses.
            done(session.envelope.rcptTo.length > 0 ? refusal(452, 'one recipient at a time') : undefined);
        },
        onData: (stream, session, done) => {
            const chunks: Buffer[] = [];
            let bytes = 0;
            stream.on('data', (chunk: Buffer) => {
                bytes += chunk.length;
                // Beyond the limit it is read to its end and not kept.
                if (bytes <= maxBytes) {
                    chunks.push(chunk);
                }
            });
            stream.once('end', () => {
                if (bytes > maxBytes) {
                    return done(refusal(552, `at most ${maxBytes} bytes`));
                }
                const to = session.envelope.rcptTo[0]?.address ?? '';
                take(to.slice(0, to.lastIndexOf('@')), Buffer.concat(chunks), session.remoteAddress).then(done, (error: unknown) => {
                    log({ msg: 'cannot read a report', error: error instanceof Error ? error.message : String(error) });
                    done(refusal(451, 'try again later'));
                });
            });
        },
    });

    /** Undefined: taken, whatever it was; its sender could do nothing about it. */
    const take = async (to: string, raw: Buffer, from: string): Promise<Error | undefined> => {
        const report = await readReport(to, raw);
        if (report === undefined) {
            log({ msg: 'came back and is no report; dropped', to, from, bytes: raw.length });
            return undefined;
        }
        const answer = await returned(report);
        // One the control plane cannot take at all would come back forever.
        if (!answer.ok && !(answer.error.kind === 'status' && answer.error.status === 400)) {
            log({ msg: 'cannot hand over a report', error: answer.error });
            return refusal(451, 'try again later');
        }
        log({ msg: answer.ok && answer.value ? 'came back' : 'came back and is not ours or known; dropped', kind: report.kind, from });
        return undefined;
    };

    // A connection that breaks, or a port scan.
    smtp.on('error', () => undefined);
    return {
        server: smtp.server,
        listen: (port, host) => new Promise((resolve, reject) => {
            smtp.server.once('error', reject);
            smtp.listen(port, host, () => {
                smtp.server.removeListener('error', reject);
                resolve();
            });
        }),
        close: () => new Promise((resolve) => smtp.close(() => resolve())),
    };
}
