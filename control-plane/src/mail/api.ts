/**
 * The mail API (ARCHITECTURE.md, "Mail"; decision 262): where a Service's or
 * Job's pods send from. Like the key API (../keys/api.ts) it has a port of
 * its own that only Project namespaces reach, and a caller is who its
 * ServiceAccount token says, here one for the mail API's audience. What it
 * may send from is its grants on Mail domains, read on every call.
 */
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { MAIL_LIMITS } from '@openupstream/sdk';
import type { Authenticate } from '../internal/auth.js';
import { identify, readBody, refusalLog, send, tooMany } from '../keys/api.js';
import type { RateLimiter } from '../keys/limit.js';
import type { KeyCaller } from '../keys/store.js';
import { type MailBudget, declaredBytes } from './budget.js';
import type { SendReply } from './send.js';

export interface MailApi {
    readonly authenticate: Authenticate;
    /** Sends a Message for the caller; undefined on an installation without Mail. */
    readonly send?: (caller: KeyCaller, body: unknown) => Promise<SendReply>;
    readonly budget: MailBudget;
    /** `callers` per Service or Job, `refusals` per source address, as for the key API; absent only in tests. */
    readonly limits?: { readonly callers: RateLimiter; readonly refusals: RateLimiter };
    readonly log?: (entry: Record<string, unknown>) => void;
}

/** As KEY_API_LIMITS, with the time a large Message needs. */
export const MAIL_API_LIMITS = { headersTimeoutMs: 5_000, requestTimeoutMs: 30_000, keepAliveTimeoutMs: 5_000, maxConnections: 1_000 } as const;

const refusals = refusalLog(Date.now, 'mail api');
const tooLarge = { status: 413, body: { error: `a request has at most ${MAIL_LIMITS.maxRequestBytes} bytes (12 MiB)` } };

async function handle(api: MailApi, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (new URL(req.url ?? '/', 'http://mail').pathname !== '/v1/messages') {
        return send(res, { status: 404, body: { error: 'not found' } });
    }
    if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return send(res, { status: 405, body: { error: 'method not allowed' } });
    }
    const identified = await identify(api, refusals, 'OUP_MAIL_TOKEN_FILE', req);
    if (!identified.ok) {
        return send(res, identified.error);
    }
    if (api.send === undefined) {
        return send(res, { status: 404, body: { error: 'this installation has no Mail' } });
    }
    const caller = identified.value;
    if (api.limits?.callers.take(`${caller.projectId}/${caller.holder}/${caller.id}`) === false) {
        return send(res, tooMany);
    }
    const bytes = declaredBytes(req.headers['content-length']);
    if (bytes > MAIL_LIMITS.maxRequestBytes) {
        // Read and thrown away: a caller whose connection closes while it still writes never sees the answer.
        req.resume();
        return send(res, tooLarge);
    }
    const release = api.budget.reserve(caller.projectId, bytes);
    if (release === undefined) {
        req.resume();
        res.setHeader('retry-after', '1');
        return send(res, { status: 503, body: { error: 'too many large Messages at once; try again in a moment' } });
    }
    try {
        const body = await readBody(req, MAIL_LIMITS.maxRequestBytes);
        return send(res, body === undefined ? { status: 400, body: { error: `expected a JSON body of at most ${MAIL_LIMITS.maxRequestBytes} bytes` } } : await api.send(caller, body.json));
    } finally {
        release();
    }
}

export function createMailApiServer(api: MailApi): Server {
    const server = createServer((req, res) => {
        handle(api, req, res).catch((error: unknown) => {
            api.log?.({ msg: 'mail api: request failed', error: error instanceof Error ? error.message : String(error) });
            if (!res.headersSent) {
                send(res, { status: 500, body: { error: 'internal error' } });
            }
        });
    });
    server.headersTimeout = MAIL_API_LIMITS.headersTimeoutMs;
    server.requestTimeout = MAIL_API_LIMITS.requestTimeoutMs;
    server.keepAliveTimeout = MAIL_API_LIMITS.keepAliveTimeoutMs;
    server.maxConnections = MAIL_API_LIMITS.maxConnections;
    return server;
}
