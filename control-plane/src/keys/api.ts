/**
 * The key API (ARCHITECTURE.md, decisions 167 and 168; docs/adr/0012-keys.md):
 * what a Service's or Job's pods call to encrypt and decrypt with a Key of
 * their Project. Its own port, reachable from Project namespaces only,
 * never routed by ingress, and the only part of the control plane customer
 * code connects to: two routes and nothing else, with small bodies.
 *
 * A caller is who its ServiceAccount token says: the Kubernetes API checks
 * the token (a TokenReview for the key API's audience), and the
 * ServiceAccount's namespace and name give the Project and the Service or
 * Job. What it may do is its grant on the Key, read on every call.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { DNS_LABEL, KEY_CALL_LIMITS, UUID } from '@openupstream/sdk';
import { z } from 'zod';
import type { Authenticate } from '../internal/auth.js';
import { type Result, err, ok } from '../result.js';
import { type KeyContext, contextProblem, decrypt, encrypt, parseCiphertext } from './cipher.js';
import type { RateLimit, RateLimiter } from './limit.js';
import type { CallableKey, KeyCaller, KeyStoreError } from './store.js';

export interface KeyApi {
    readonly authenticate: Authenticate;
    readonly keyForCall: (caller: KeyCaller, name: string) => Promise<CallableKey | undefined>;
    readonly openMaterial: (projectId: string, keyId: string, version: number) => Promise<Result<Buffer, KeyStoreError>>;
    /** Writes a call's record; absent only in tests. A rejection fails the call. */
    readonly record?: (call: RecordedCall) => Promise<void>;
    /** The limits of decision 169; absent only in tests. */
    readonly limits?: KeyApiLimits;
    readonly log?: (entry: Record<string, unknown>) => void;
}

export interface Reply {
    readonly status: number;
    readonly body: unknown;
}

export type KeyOperation = 'encrypt' | 'decrypt';

/**
 * What a caller may send, counted in this replica's memory (./limit.ts):
 * `callers` per Service or Job across every Key name, so changing the name
 * buys nothing; `calls` per Service or Job and Key name, whatever the
 * outcome and whether or not the Key exists; both checked before anything
 * is read. `refusals` per source address, for callers without a valid
 * token. `limited` is told of each call above a limit, to count it for the
 * record.
 */
export interface KeyApiLimits {
    readonly callers: RateLimiter;
    readonly calls: RateLimiter;
    readonly refusals: RateLimiter;
    readonly limited: (caller: KeyCaller, name: string, operation: KeyOperation) => void;
}

/** 20 calls a second with a burst of 40 per Service or Job and Key name, on each replica. */
export const CALL_LIMIT: RateLimit = { perSecond: 20, burst: 40 };
/** 100 calls a second with a burst of 200 per Service or Job over all Key names, on each replica: five Keys at their full rate. */
export const CALLER_LIMIT: RateLimit = { perSecond: 100, burst: 200 };
/** Refused tokens per source address: a pod with a wrong token learns it at once and has no reason to go on. */
export const REFUSAL_LIMIT: RateLimit = { perSecond: 1, burst: 10 };

/**
 * The Service or Job a ServiceAccount stands for, from its name as a
 * TokenReview gives it: `system:serviceaccount:project-<id>:svc-<id>` or
 * `…:job-<id>`. Undefined for any other ServiceAccount, such as an
 * operator's or a namespace's `default`.
 */
export const callerOf = (username: string): KeyCaller | undefined => {
    const [system, kind, namespace, name, ...rest] = username.split(':');
    const projectId = namespace?.startsWith('project-') === true ? namespace.slice('project-'.length) : undefined;
    const holder = name?.startsWith('svc-') === true ? 'service' : name?.startsWith('job-') === true ? 'job' : undefined;
    const id = name?.slice(4);
    return system === 'system' && kind === 'serviceaccount' && rest.length === 0 && projectId !== undefined && UUID.test(projectId) && holder !== undefined && id !== undefined && UUID.test(id)
        ? { projectId, holder, id }
        : undefined;
};

/** How long a token's review is remembered (decision 168): the Kubernetes API is asked once a minute per pod, and a deleted pod's token works that long at most. */
export const REVIEW_MEMORY_MS = 60_000;
/** Remembered reviews, at most: above it the oldest go. */
const REVIEW_MEMORY_ENTRIES = 10_000;

/**
 * `authenticate` with its successes remembered for REVIEW_MEMORY_MS, by the
 * token's SHA-256. A refusal or a failed review is asked again next time.
 */
export function rememberingAuthenticator(authenticate: Authenticate, now: () => number = Date.now): Authenticate {
    const remembered = new Map<string, { readonly username: string; readonly until: number }>();
    return async (token) => {
        const digest = createHash('sha256').update(token).digest('base64');
        const known = remembered.get(digest);
        if (known !== undefined && known.until > now()) {
            return { ok: true, value: { username: known.username } };
        }
        remembered.delete(digest);
        const reviewed = await authenticate(token);
        if (reviewed.ok) {
            if (remembered.size >= REVIEW_MEMORY_ENTRIES) {
                // A Map lists its entries in the order they were set: the first is the oldest.
                const oldest = remembered.keys().next();
                if (oldest.done !== true) {
                    remembered.delete(oldest.value);
                }
            }
            remembered.set(digest, { username: reviewed.value.username, until: now() + REVIEW_MEMORY_MS });
        }
        return reviewed;
    };
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const context = z.record(z.string(), z.string()).optional();
const encryptInput = z.strictObject({ plaintext: z.string().regex(BASE64, 'standard base64'), context });
const decryptInput = z.strictObject({ ciphertext: z.string().min(1), context });

const invalid = (message: string): Reply => ({ status: 400, body: { error: message } });
/** One answer for every ciphertext that does not decrypt, so it does not say whether the context, the Key or the data was wrong. */
const cannotDecrypt: Reply = { status: 400, body: { error: 'cannot decrypt: the ciphertext, its Key or the context does not match' } };
const notFound: Reply = { status: 404, body: { error: 'not found' } };
export const tooMany: Reply = { status: 429, body: { error: 'too many calls; try again in a moment' } };
const pendingDeletion = (name: string): Reply => ({ status: 409, body: { error: `the Key ${name} is pending deletion` } });

const allows = (access: CallableKey['access'], operation: KeyOperation): boolean => access === 'both' || access === operation;

/** How a call ended, as its record says (decision 169). */
export type CallOutcome = 'ok' | 'forbidden' | 'pending-deletion' | 'invalid' | 'cannot-decrypt' | 'rate-limited';

/** One call as it is recorded: never a plaintext or a ciphertext. */
export interface RecordedCall {
    readonly caller: KeyCaller;
    readonly keyId: string;
    /** The version that encrypted or was asked to decrypt; null when the call did not get that far. */
    readonly version: number | null;
    readonly operation: KeyOperation;
    readonly outcome: CallOutcome;
    /** The context as sent; null when the body gave none that could be read. */
    readonly context: KeyContext | null;
    /** More than 1 only for `rate-limited`: how many calls a minute's row stands for. */
    readonly calls: number;
}

interface Answer {
    readonly reply: Reply;
    /** What to record; undefined for a Key the Project has not, which has no record to go into. */
    readonly entry?: Pick<RecordedCall, 'keyId' | 'version' | 'outcome' | 'context'>;
}

/** The context of a body that is not otherwise valid, for the record: only if it is one within the limits. */
const contextOf = (body: unknown): KeyContext | null => {
    const parsed = z.object({ context }).safeParse(body);
    return parsed.success && parsed.data.context !== undefined && contextProblem(parsed.data.context) === undefined ? parsed.data.context : null;
};

async function answer(api: KeyApi, caller: KeyCaller, name: string, operation: KeyOperation, body: unknown): Promise<Answer> {
    const key = await api.keyForCall(caller, name);
    if (key === undefined) {
        return { reply: notFound };
    }
    const entry = (outcome: CallOutcome, version: number | null, used: KeyContext | null) => ({ keyId: key.id, version, outcome, context: used });
    if (!allows(key.access, operation)) {
        return {
            reply: { status: 403, body: { error: `this ${caller.holder === 'service' ? 'Service' : 'Job'} has no grant to ${operation} with the Key ${name}` } },
            entry: entry('forbidden', null, contextOf(body)),
        };
    }
    if (key.state !== 'active') {
        return { reply: pendingDeletion(name), entry: entry('pending-deletion', null, contextOf(body)) };
    }
    if (operation === 'encrypt') {
        const input = encryptInput.safeParse(body);
        if (!input.success) {
            return { reply: invalid('expected {plaintext: base64, context?: {name: string}}'), entry: entry('invalid', null, contextOf(body)) };
        }
        const plaintext = Buffer.from(input.data.plaintext, 'base64');
        if (plaintext.length > KEY_CALL_LIMITS.maxPlaintextBytes) {
            return { reply: invalid(`a plaintext has at most ${KEY_CALL_LIMITS.maxPlaintextBytes} bytes`), entry: entry('invalid', null, contextOf(body)) };
        }
        const used: KeyContext = input.data.context ?? {};
        const problem = contextProblem(used);
        if (problem !== undefined) {
            return { reply: invalid(problem), entry: entry('invalid', null, null) };
        }
        const material = await api.openMaterial(caller.projectId, key.id, key.version);
        if (!material.ok) {
            // Deleted between the two reads.
            if (material.error.kind === 'pending-deletion') {
                return { reply: pendingDeletion(name), entry: entry('pending-deletion', null, used) };
            }
            throw new Error(`cannot open the Key's material: ${material.error.kind}`);
        }
        return { reply: { status: 200, body: { ciphertext: encrypt(material.value, key.id, key.version, plaintext, used) } }, entry: entry('ok', key.version, used) };
    }
    const input = decryptInput.safeParse(body);
    if (!input.success) {
        return { reply: invalid('expected {ciphertext: string, context?: {name: string}}'), entry: entry('invalid', null, contextOf(body)) };
    }
    const used: KeyContext = input.data.context ?? {};
    const header = parseCiphertext(input.data.ciphertext);
    if (contextProblem(used) !== undefined) {
        return { reply: cannotDecrypt, entry: entry('cannot-decrypt', null, null) };
    }
    if (!header.ok || header.value.keyId !== key.id) {
        return { reply: cannotDecrypt, entry: entry('cannot-decrypt', null, used) };
    }
    const material = await api.openMaterial(caller.projectId, key.id, header.value.version);
    if (!material.ok) {
        if (material.error.kind === 'not-found') {
            return { reply: cannotDecrypt, entry: entry('cannot-decrypt', null, used) };
        }
        if (material.error.kind === 'pending-deletion') {
            return { reply: pendingDeletion(name), entry: entry('pending-deletion', null, used) };
        }
        throw new Error(`cannot open the Key's material: ${material.error.kind}`);
    }
    const plaintext = decrypt(material.value, header.value, used);
    return plaintext.ok
        ? { reply: { status: 200, body: { plaintext: plaintext.value.toString('base64') } }, entry: entry('ok', header.value.version, used) }
        : { reply: cannotDecrypt, entry: entry('cannot-decrypt', header.value.version, used) };
}

/**
 * One call of an authenticated caller: its grant first, then the Key's
 * state, then the work. The call is recorded before it is answered
 * (decision 169): if the record cannot be written, the call fails and no
 * plaintext leaves, so nothing is ever decrypted without a trace.
 */
export async function keyCall(api: KeyApi, caller: KeyCaller, name: string, operation: KeyOperation, body: unknown): Promise<Reply> {
    const { reply, entry } = await answer(api, caller, name, operation, body);
    if (entry !== undefined) {
        await api.record?.({ caller, operation, calls: 1, ...entry });
    }
    return reply;
}

const callPath = /^\/v1\/keys\/([^/]+)\/(encrypt|decrypt)$/;

export const send = (res: ServerResponse, reply: Reply): void => {
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
};

/** The request's body as JSON; undefined when it has more than `maxBytes` or is no JSON. */
export const readBody = async (req: IncomingMessage, maxBytes: number): Promise<{ readonly json: unknown } | undefined> => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req) {
        bytes += (chunk as Buffer).length;
        if (bytes > maxBytes) {
            return undefined;
        }
        chunks.push(chunk as Buffer);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    // JSON.parse has no non-throwing form; this turns its throw into a value right here.
    try {
        return { json: JSON.parse(text) as unknown };
    } catch {
        return undefined;
    }
};

/**
 * Refused tokens, logged at most once per REFUSAL_LOG_MS with how many
 * there were: a pod can send them as fast as it likes, and a line each
 * would be its way to fill the log.
 */
export const REFUSAL_LOG_MS = 10_000;
export const refusalLog = (now: () => number = Date.now, name = 'key api') => {
    let since = 0;
    let count = 0;
    return {
        note(log: KeyApi['log'], error: unknown): void {
            count += 1;
            if (now() - since >= REFUSAL_LOG_MS) {
                log?.({ msg: `${name}: tokens refused`, count, last: error });
                since = now();
                count = 0;
            }
        },
    };
};
const refusals = refusalLog();

/**
 * What a connection gets before it is dropped. The key API shares its
 * process with the public and the internal API, and its callers are
 * customers' containers: a slow or idle one must not hold a socket for
 * Node's defaults of a minute for the headers and five for the request.
 */
export const KEY_API_LIMITS = { headersTimeoutMs: 5_000, requestTimeoutMs: 10_000, keepAliveTimeoutMs: 5_000, maxConnections: 2_000 } as const;

/**
 * Who calls the key API or the mail API: the Service or Job its bearer token
 * names, or the answer for a caller without a valid one.
 */
export async function identify(
    api: { readonly authenticate: Authenticate; readonly limits?: { readonly refusals: RateLimiter }; readonly log?: KeyApi['log'] },
    refused: ReturnType<typeof refusalLog>,
    tokenFileEnv: string,
    req: IncomingMessage,
): Promise<Result<KeyCaller, Reply>> {
    // The address a pod's connection comes from is the pod's own: nothing proxies these APIs.
    const address = req.socket.remoteAddress ?? '';
    if (api.limits !== undefined && !api.limits.refusals.has(address)) {
        return err(tooMany);
    }
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (token === undefined) {
        api.limits?.refusals.take(address);
        return err({ status: 401, body: { error: `bearer token required: the file ${tokenFileEnv} names` } });
    }
    const reviewed = await api.authenticate(token);
    if (!reviewed.ok) {
        if (reviewed.error.kind === 'unauthenticated') {
            api.limits?.refusals.take(address);
        }
        refused.note(api.log, reviewed.error);
        return err(reviewed.error.kind === 'review-failed' ? { status: 503, body: { error: 'cannot check the token now' } } : { status: 401, body: { error: 'invalid token' } });
    }
    const caller = callerOf(reviewed.value.username);
    if (caller === undefined) {
        api.limits?.refusals.take(address);
        refused.note(api.log, { kind: 'not-a-service-or-job', username: reviewed.value.username });
        return err({ status: 401, body: { error: 'invalid token' } });
    }
    return ok(caller);
}

async function handle(api: KeyApi, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const match = callPath.exec(new URL(req.url ?? '/', 'http://keys').pathname);
    const name = match?.[1];
    const operation = match?.[2] as KeyOperation | undefined;
    if (name === undefined || operation === undefined || !DNS_LABEL.test(name)) {
        return send(res, notFound);
    }
    if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return send(res, { status: 405, body: { error: 'method not allowed' } });
    }
    const identified = await identify(api, refusals, 'OUP_KEYS_TOKEN_FILE', req);
    if (!identified.ok) {
        return send(res, identified.error);
    }
    const caller = identified.value;
    const who = `${caller.projectId}/${caller.holder}/${caller.id}`;
    // The caller's own bucket first: a call it refuses takes nothing from the Key's.
    if (api.limits !== undefined && (!api.limits.callers.take(who) || !api.limits.calls.take(`${who}/${name}`))) {
        api.limits.limited(caller, name, operation);
        return send(res, tooMany);
    }
    const body = await readBody(req, KEY_CALL_LIMITS.maxBodyBytes);
    if (body === undefined) {
        return send(res, invalid(`expected a JSON body of at most ${KEY_CALL_LIMITS.maxBodyBytes} bytes`));
    }
    return send(res, await keyCall(api, caller, name, operation, body.json));
}

export function createKeyApiServer(api: KeyApi): Server {
    const server = createServer((req, res) => {
        handle(api, req, res).catch((error: unknown) => {
            api.log?.({ msg: 'key api: request failed', error: error instanceof Error ? error.message : String(error) });
            if (!res.headersSent) {
                send(res, { status: 500, body: { error: 'internal error' } });
            }
        });
    });
    server.headersTimeout = KEY_API_LIMITS.headersTimeoutMs;
    server.requestTimeout = KEY_API_LIMITS.requestTimeoutMs;
    server.keepAliveTimeout = KEY_API_LIMITS.keepAliveTimeoutMs;
    server.maxConnections = KEY_API_LIMITS.maxConnections;
    return server;
}
