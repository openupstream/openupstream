/**
 * Calls from inside a Service's or Job's container to one of the platform's
 * APIs for them, the key API and the mail API: with the token the platform
 * keeps in a file and replaces about once an hour, so it is read on every
 * call. Node only.
 */
import { readFile } from 'node:fs/promises';
import { errorMessage } from './index.js';

export type PodCallError =
    /** This container has no grant: the two environment variables are missing. */
    | { readonly kind: 'no-identity'; readonly message: string }
    /** The API could not be reached, also after trying again. */
    | { readonly kind: 'unreachable'; readonly message: string }
    /** The API's answer. */
    | { readonly kind: 'status'; readonly status: number; readonly message: string };

export type PodCallResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: PodCallError };

export interface PodCallOptions {
    /** The process's environment by default. */
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fetch?: typeof fetch;
    readonly readToken?: (path: string) => Promise<string>;
    /**
     * How often a call that could not connect is tried again, a second
     * apart (5 by default). A container's connections in its first second
     * are refused, until the platform's network knows its address.
     */
    readonly retries?: number;
    readonly retryDelayMs?: number;
    /** How long one attempt may take before it counts as not connected. */
    readonly timeoutMs?: number;
}

export interface PodApi {
    readonly urlEnv: string;
    readonly tokenFileEnv: string;
    /** What the container lacks when the two are not set. */
    readonly missing: string;
    readonly timeoutMs: number;
    /** Statuses that are tried again like a refused connection. */
    readonly retryStatuses?: readonly number[];
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function podCaller(api: PodApi, options: PodCallOptions) {
    const env = options.env ?? process.env;
    const request = options.fetch ?? fetch;
    const readToken = options.readToken ?? ((path: string) => readFile(path, 'utf8'));
    const retries = options.retries ?? 5;
    const retryDelayMs = options.retryDelayMs ?? 1000;
    const timeoutMs = options.timeoutMs ?? api.timeoutMs;

    return async <T>(path: string, body: unknown): Promise<PodCallResult<T>> => {
        const url = env[api.urlEnv];
        const tokenFile = env[api.tokenFileEnv];
        if (url === undefined || url === '' || tokenFile === undefined || tokenFile === '') {
            return { ok: false, error: { kind: 'no-identity', message: `${api.urlEnv} and ${api.tokenFileEnv} are not set: ${api.missing}` } };
        }
        const json = JSON.stringify(body);
        const attempt = async (left: number): Promise<PodCallResult<T>> => {
            const sent = await readToken(tokenFile)
                .then((token) =>
                    request(`${url}${path}`, {
                        method: 'POST',
                        headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' },
                        body: json,
                        // A connection that is accepted but never answered must not hold the caller for good.
                        signal: AbortSignal.timeout(timeoutMs),
                    }),
                )
                .then(
                    (response) => ({ response }),
                    (error: unknown) => ({ failure: error instanceof Error ? error.message : String(error) }),
                );
            if ('failure' in sent) {
                if (left > 0) {
                    await wait(retryDelayMs);
                    return attempt(left - 1);
                }
                return { ok: false, error: { kind: 'unreachable', message: sent.failure } };
            }
            const answer: unknown = await sent.response.json().catch(() => undefined);
            if (left > 0 && api.retryStatuses?.includes(sent.response.status) === true) {
                await wait(retryDelayMs);
                return attempt(left - 1);
            }
            return sent.response.ok
                ? { ok: true, value: answer as T }
                : { ok: false, error: { kind: 'status', status: sent.response.status, message: errorMessage(answer, sent.response.statusText || `HTTP ${sent.response.status}`) } };
        };
        return attempt(retries);
    };
}
