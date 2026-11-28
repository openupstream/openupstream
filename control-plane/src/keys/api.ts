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
import type { Result } from '../result.js';
import { type KeyContext, contextProblem, decrypt, encrypt, parseCiphertext } from './cipher.js';
import type { CallableKey, KeyCaller, KeyStoreError } from './store.js';

export interface KeyApi {
    readonly authenticate: Authenticate;
    readonly keyForCall: (caller: KeyCaller, name: string) => Promise<CallableKey | undefined>;
    readonly openMaterial: (projectId: string, keyId: string, version: number) => Promise<Result<Buffer, KeyStoreError>>;
    readonly log?: (entry: Record<string, unknown>) => void;
}

interface Reply {
    readonly status: number;
    readonly body: unknown;
}

export type KeyOperation = 'encrypt' | 'decrypt';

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
const pendingDeletion = (name: string): Reply => ({ status: 409, body: { error: `the Key ${name} is pending deletion` } });

const allows = (access: CallableKey['access'], operation: KeyOperation): boolean => access === 'both' || access === operation;

/** One call of an authenticated caller: its grant first, then the Key's state, then the work. */
export async function keyCall(api: KeyApi, caller: KeyCaller, name: string, operation: KeyOperation, body: unknown): Promise<Reply> {
    const key = await api.keyForCall(caller, name);
    if (key === undefined) {
        return notFound;
    }
    if (!allows(key.access, operation)) {
        return { status: 403, body: { error: `this ${caller.holder === 'service' ? 'Service' : 'Job'} has no grant to ${operation} with the Key ${name}` } };
    }
    if (key.state !== 'active') {
        return pendingDeletion(name);
    }
    if (operation === 'encrypt') {
        const input = encryptInput.safeParse(body);
        if (!input.success) {
            return invalid('expected {plaintext: base64, context?: {name: string}}');
        }
        const plaintext = Buffer.from(input.data.plaintext, 'base64');
        if (plaintext.length > KEY_CALL_LIMITS.maxPlaintextBytes) {
            return invalid(`a plaintext has at most ${KEY_CALL_LIMITS.maxPlaintextBytes} bytes`);
        }
        const used: KeyContext = input.data.context ?? {};
        const problem = contextProblem(used);
        if (problem !== undefined) {
            return invalid(problem);
        }
        const material = await api.openMaterial(caller.projectId, key.id, key.version);
        if (!material.ok) {
            // Deleted between the two reads.
            if (material.error.kind === 'pending-deletion') {
                return pendingDeletion(name);
            }
            throw new Error(`cannot open the Key's material: ${material.error.kind}`);
        }
        return { status: 200, body: { ciphertext: encrypt(material.value, key.id, key.version, plaintext, used) } };
    }
    const input = decryptInput.safeParse(body);
    if (!input.success) {
        return invalid('expected {ciphertext: string, context?: {name: string}}');
    }
    const used: KeyContext = input.data.context ?? {};
    const header = parseCiphertext(input.data.ciphertext);
    if (!header.ok || header.value.keyId !== key.id || contextProblem(used) !== undefined) {
        return cannotDecrypt;
    }
    const material = await api.openMaterial(caller.projectId, key.id, header.value.version);
    if (!material.ok) {
        if (material.error.kind === 'not-found') {
            return cannotDecrypt;
        }
        if (material.error.kind === 'pending-deletion') {
            return pendingDeletion(name);
        }
        throw new Error(`cannot open the Key's material: ${material.error.kind}`);
    }
    const plaintext = decrypt(material.value, header.value, used);
    return plaintext.ok ? { status: 200, body: { plaintext: plaintext.value.toString('base64') } } : cannotDecrypt;
}

const callPath = /^\/v1\/keys\/([^/]+)\/(encrypt|decrypt)$/;

const send = (res: ServerResponse, reply: Reply): void => {
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
};

/** The request's body as JSON; undefined when it is larger than the limit or no JSON. */
const readBody = async (req: IncomingMessage): Promise<{ readonly json: unknown } | undefined> => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req) {
        bytes += (chunk as Buffer).length;
        if (bytes > KEY_CALL_LIMITS.maxBodyBytes) {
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
export const refusalLog = (now: () => number = Date.now) => {
    let since = 0;
    let count = 0;
    return {
        note(log: KeyApi['log'], error: unknown): void {
            count += 1;
            if (now() - since >= REFUSAL_LOG_MS) {
                log?.({ msg: 'key api: tokens refused', count, last: error });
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
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (token === undefined) {
        return send(res, { status: 401, body: { error: 'bearer token required: the file OUP_KEYS_TOKEN_FILE names' } });
    }
    const reviewed = await api.authenticate(token);
    if (!reviewed.ok) {
        refusals.note(api.log, reviewed.error);
        return reviewed.error.kind === 'review-failed'
            ? send(res, { status: 503, body: { error: 'cannot check the token now' } })
            : send(res, { status: 401, body: { error: 'invalid token' } });
    }
    const caller = callerOf(reviewed.value.username);
    if (caller === undefined) {
        refusals.note(api.log, { kind: 'not-a-service-or-job', username: reviewed.value.username });
        return send(res, { status: 401, body: { error: 'invalid token' } });
    }
    const body = await readBody(req);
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
