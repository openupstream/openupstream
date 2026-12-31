/**
 * One SMTP connection to a recipient's server, over nodemailer's
 * (ARCHITECTURE.md, "Mail"; decision 249): STARTTLS where offered, TLS 1.2
 * or newer, the certificate not verified, as between mail servers.
 */
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import { type Result, err, ok } from '../result.js';
import { type Failure, type SmtpError, failureOf } from './answer.js';
import type { MailHost } from './mx.js';

export interface Envelope {
    readonly from: string;
    readonly to: string;
}

export interface Connection {
    readonly host: MailHost;
    readonly encrypted: boolean;
    /** False once it is closed, by either side. */
    readonly usable: () => boolean;
    /** The server's answer to the message. After a failure that is not the message's own the connection is closed. */
    readonly send: (envelope: Envelope, content: Buffer) => Promise<Result<string, Failure>>;
    readonly close: () => void;
}

export type Connect = (hosts: readonly MailHost[]) => Promise<Result<Connection, Failure & { readonly host: string }>>;

export interface ConnectSettings {
    /** The greeting name: the reverse DNS name of the address it is sent from. */
    readonly name: () => string;
    readonly port?: number;
}

/** Together below a lease's five minutes, with the wait before them (./destination.ts). */
const OPEN_TIMEOUT_MS = 60_000;
const HOST_TIMEOUT_MS = 20_000;
const SEND_TIMEOUT_MS = 100_000;
const MIN_LEFT_MS = 1_000;

const timedOut = (what: string): SmtpError => ({ message: `timeout ${what}` });

interface NotOpen {
    readonly error: SmtpError;
    /** It failed during the change to TLS, so without it may do. */
    readonly tls: boolean;
}

/** The connection once it is ready for a message, or why it is not. */
function open(host: MailHost, settings: ConnectSettings, plain: boolean, timeoutMs: number): Promise<Result<SMTPConnection, NotOpen>> {
    return new Promise((resolve) => {
        const smtp = new SMTPConnection({
            host: host.address,
            port: settings.port ?? 25,
            name: settings.name(),
            secure: false,
            ignoreTLS: plain,
            opportunisticTLS: true,
            tls: { rejectUnauthorized: false, minVersion: 'TLSv1.2', servername: host.name },
            connectionTimeout: timeoutMs,
            greetingTimeout: timeoutMs,
            socketTimeout: SEND_TIMEOUT_MS,
            logger: false,
        });
        const timer = setTimeout(() => fail(timedOut('while connecting')), timeoutMs);
        const fail = (error: SmtpError): void => {
            clearTimeout(timer);
            resolve(err({ error, tls: smtp.upgrading === true }));
            smtp.close();
        };
        // Stays for the connection's life: an error without a listener would end the process.
        smtp.on('error', fail);
        smtp.once('end', () => fail({ message: 'the connection was closed' }));
        smtp.connect((error) => {
            if (error !== undefined) {
                return fail(error);
            }
            clearTimeout(timer);
            resolve(ok(smtp));
        });
    });
}

const send = (smtp: SMTPConnection, envelope: Envelope, content: Buffer): Promise<Result<string, SmtpError>> =>
    new Promise((resolve) => {
        const settle = (result: Result<string, SmtpError>): void => {
            clearTimeout(timer);
            smtp.removeListener('error', onError);
            smtp.removeListener('end', onEnd);
            resolve(result);
        };
        const onError = (error: SmtpError): void => settle(err(error));
        // The server's last answer, if there was one, is reported right after this event.
        const onEnd = (): void => void setImmediate(() => settle(err({ message: 'the connection was closed' })));
        const timer = setTimeout(() => settle(err(timedOut('while sending'))), SEND_TIMEOUT_MS);
        smtp.once('error', onError);
        smtp.once('end', onEnd);
        smtp.send({ from: envelope.from, to: envelope.to, size: content.length }, content, (error, info) =>
            settle(error !== null || info === undefined ? err(error ?? { message: 'no answer' }) : ok(info.response)),
        );
    });

/** Makes the connection ready for the next message after one was refused. */
const reset = (smtp: SMTPConnection): Promise<boolean> =>
    new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 10_000);
        smtp.reset((error) => {
            clearTimeout(timer);
            resolve(error === null);
        });
    });

const connectionOver = (smtp: SMTPConnection, host: MailHost): Connection => ({
    host,
    encrypted: smtp.secure,
    usable: () => !smtp.destroyed,
    close: () => (smtp.destroyed ? undefined : smtp.quit()),
    send: async (envelope, content) => {
        const sent = await send(smtp, envelope, content);
        if (sent.ok) {
            return sent;
        }
        const failure = failureOf(sent.error);
        if (failure.scope !== 'message' || !(await reset(smtp))) {
            smtp.close();
        }
        return err(failure);
    },
});

/** Connects to the first of the servers that takes it, each once more without TLS where STARTTLS fails. */
export const smtpConnect =
    (settings: ConnectSettings): Connect =>
    async (hosts) => {
        const deadline = Date.now() + OPEN_TIMEOUT_MS;
        let last: Failure & { readonly host: string } = { result: 'deferred', scope: 'destination', response: 'no mail server', host: '' };
        for (const host of hosts) {
            for (const plain of [false, true]) {
                const left = Math.min(HOST_TIMEOUT_MS, deadline - Date.now());
                if (left < MIN_LEFT_MS) {
                    return err(last);
                }
                const opened = await open(host, settings, plain, left);
                if (opened.ok) {
                    return ok(connectionOver(opened.value, host));
                }
                last = { ...failureOf(opened.error.error), host: host.name };
                if (!opened.error.tls) {
                    break;
                }
            }
        }
        return err(last);
    };
