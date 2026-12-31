/**
 * Calling a Project's webhook (ARCHITECTURE.md, "Mail"; decision 263), as
 * Standard Webhooks 1.0.0 has it. The URL is the customer's choice, so a
 * call never reaches an address inside the cluster or a private network:
 * the connection is made to an address checked in the same lookup, and no
 * redirect is followed. What the server answers beyond its status is not
 * read, and not shown to anyone.
 */
import { createHmac } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import { request } from 'node:https';
import { type LookupFunction, isIP } from 'node:net';
import type { MailWebhookCall } from '@openupstream/sdk';
import type pg from 'pg';
import { isForbiddenAddress } from '../registry.js';
import { type Result, err, ok } from '../result.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { type WebhookCall, recordWebhookCall, takeWebhookCalls } from './webhooks.js';

const TIMEOUT_MS = 15_000;
const NOT_PUBLIC = 'its host is at an address that is not public';

/** `v1,<HMAC-SHA256 of "id.timestamp.body">` per secret, separated by spaces. */
export const webhookSignature = (secrets: readonly string[], id: string, timestamp: number, body: string): string =>
    secrets.map((secret) => `v1,${createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64')).update(`${id}.${timestamp}.${body}`).digest('base64')}`).join(' ');

/** Looks a name up and refuses it when any of its addresses is not public; the connection takes one of those looked at here. */
const publicLookup: LookupFunction = (hostname, options, done) =>
    dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
        const [first] = addresses ?? [];
        if (error !== null || first === undefined) {
            return done(error ?? new Error('no address'), '', 4);
        }
        if (addresses.some(({ address }) => isForbiddenAddress(address))) {
            return done(new Error(NOT_PUBLIC), '', 4);
        }
        return options.all === true ? done(null, addresses) : done(null, first.address, first.family);
    });

export interface CallSettings {
    readonly timeoutMs?: number;
    /** For tests, whose receiver is on loopback with a certificate of its own. */
    readonly lookup?: LookupFunction;
    readonly ca?: string;
}

/** Why a call failed, for the Project's Members: ours or Node's words, never the server's. */
const reasonOf = (error: NodeJS.ErrnoException): string =>
    error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN' ? 'its host cannot be looked up' : (error.code ?? error.message) === error.message ? error.message : `${error.code}: ${error.message}`;

/** POSTs the event; ok for a 2xx. */
export function callWebhook(call: WebhookCall, now: Date, settings: CallSettings = {}): Promise<Result<void, string>> {
    const url = new URL(call.url);
    const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
    // An address in the URL itself is not looked up.
    if (settings.lookup === undefined && isIP(host) !== 0 && isForbiddenAddress(host)) {
        return Promise.resolve(err(NOT_PUBLIC));
    }
    if (call.secrets.length === 0) {
        return Promise.resolve(err('its secret cannot be opened'));
    }
    const { id, type, at } = call.event;
    const body = JSON.stringify({ type: `mail.${type}`, timestamp: at, data: call.event } satisfies MailWebhookCall);
    const timestamp = Math.floor(now.getTime() / 1000);
    const timeoutMs = settings.timeoutMs ?? TIMEOUT_MS;
    return new Promise((resolve) => {
        const posting = request(url, {
            method: 'POST',
            agent: false,
            lookup: settings.lookup ?? publicLookup,
            signal: AbortSignal.timeout(timeoutMs),
            ...(settings.ca === undefined ? {} : { ca: settings.ca }),
            headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(body),
                'user-agent': 'openupstream-webhooks/1',
                'webhook-id': id,
                'webhook-timestamp': String(timestamp),
                'webhook-signature': webhookSignature(call.secrets, id, timestamp, body),
            },
        });
        posting.once('response', (response) => {
            const status = response.statusCode ?? 0;
            resolve(status >= 200 && status < 300 ? ok(undefined) : err(status >= 300 && status < 400 ? `it answered ${status}, and redirects are not followed` : `it answered ${status}`));
            posting.destroy();
        });
        // Stays: closing the connection above can end in an error too.
        posting.on('error', (error: NodeJS.ErrnoException) => resolve(err(error.name === 'AbortError' || error.name === 'TimeoutError' ? `no answer within ${timeoutMs / 1000} seconds` : reasonOf(error))));
        posting.end(body);
    });
}

export interface WebhookCallsDeps {
    readonly pool: pg.Pool;
    readonly kek: KeyEncryptionKey;
    readonly log: (entry: Record<string, unknown>) => void;
    /** `callWebhook` unless a test brings its own. */
    readonly call?: (call: WebhookCall) => Promise<Result<void, string>>;
}

/** Calls on their way at once, all webhooks together. */
const AT_ONCE = 50;

/**
 * A pass starts the calls that are due and does not wait for them, so a
 * slow receiver holds up nobody else's events. `settled` waits for them.
 */
export function webhookCalls({ pool, kek, log, call = (due) => callWebhook(due, new Date()) }: WebhookCallsDeps): { readonly pass: () => Promise<void>; readonly settled: () => Promise<void> } {
    const running = new Set<Promise<void>>();
    return {
        pass: async () => {
            const room = AT_ONCE - running.size;
            for (const due of room > 0 ? await takeWebhookCalls(pool, kek, room) : []) {
                const calling = call(due)
                    .then((result) => recordWebhookCall(pool, due, result))
                    // Its lease runs out, and it is made again.
                    .catch((error: unknown) => log({ msg: 'cannot record a webhook call', event: due.event.id, error: error instanceof Error ? error.message : String(error) }))
                    .finally(() => running.delete(calling));
                running.add(calling);
            }
        },
        settled: async () => {
            await Promise.all(running);
        },
    };
}
