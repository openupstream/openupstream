/**
 * Encrypting and decrypting with a Key from inside a Service or Job
 * (`@openupstream/sdk/keys`; ARCHITECTURE.md, "Keys"). An entry point of
 * its own, since it reads a file and so runs in Node only; the rest of the
 * sdk also runs in a browser.
 *
 * A container whose Service or Job has a grant on a Key (`oup key grant`)
 * gets `OUP_KEYS_URL` and `OUP_KEYS_TOKEN_FILE`. The platform replaces the
 * token in that file about once an hour, so it is read on every call.
 */
import { readFile } from 'node:fs/promises';
import { KEYS_TOKEN_FILE_ENV, KEYS_URL_ENV } from './internal.js';
import { errorMessage } from './index.js';
import { KEY_CALL_LIMITS } from './model.js';

/** Strings given with a value when it is encrypted, which must be given again, equal, to decrypt it. Not secret, and recorded. */
export type KeyContext = Readonly<Record<string, string>>;

export type KeysError =
    /** This container has no grant on any Key: the two environment variables are missing. */
    | { readonly kind: 'no-identity'; readonly message: string }
    /** The key API could not be reached, also after trying again. */
    | { readonly kind: 'unreachable'; readonly message: string }
    /** The key API's answer: 403 without a grant for the operation, 404 for no such Key, 400 for what cannot be decrypted, 429 above the rate limit, … */
    | { readonly kind: 'status'; readonly status: number; readonly message: string };

export type KeysResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: KeysError };

export interface KeysOptions {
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
    /** How long one attempt may take before it counts as not connected (10 s by default). */
    readonly timeoutMs?: number;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The client for the key API of the container it runs in. */
export function keys(options: KeysOptions = {}) {
    const env = options.env ?? process.env;
    const request = options.fetch ?? fetch;
    const readToken = options.readToken ?? ((path: string) => readFile(path, 'utf8'));
    const retries = options.retries ?? 5;
    const retryDelayMs = options.retryDelayMs ?? 1000;
    const timeoutMs = options.timeoutMs ?? 10_000;

    const call = async <T>(key: string, operation: 'encrypt' | 'decrypt', body: unknown): Promise<KeysResult<T>> => {
        const url = env[KEYS_URL_ENV];
        const tokenFile = env[KEYS_TOKEN_FILE_ENV];
        if (url === undefined || url === '' || tokenFile === undefined || tokenFile === '') {
            return {
                ok: false,
                error: { kind: 'no-identity', message: `${KEYS_URL_ENV} and ${KEYS_TOKEN_FILE_ENV} are not set: this Service or Job has no grant on a Key (oup key grant)` },
            };
        }
        const attempt = async (left: number): Promise<KeysResult<T>> => {
            const sent = await readToken(tokenFile)
                .then((token) =>
                    request(`${url}/v1/keys/${encodeURIComponent(key)}/${operation}`, {
                        method: 'POST',
                        headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' },
                        body: JSON.stringify(body),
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
            return sent.response.ok ? { ok: true, value: answer as T } : { ok: false, error: { kind: 'status', status: sent.response.status, message: errorMessage(answer, sent.response.statusText || `HTTP ${sent.response.status}`) } };
        };
        return attempt(retries);
    };

    return {
        /**
         * Encrypts at most KEY_CALL_LIMITS.maxPlaintextBytes bytes with the
         * Key `key` of this Project. The result is a string to store
         * anywhere; it names its Key and version.
         */
        async encrypt(key: string, plaintext: Uint8Array | string, context?: KeyContext): Promise<KeysResult<string>> {
            const bytes = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : Buffer.from(plaintext);
            if (bytes.length > KEY_CALL_LIMITS.maxPlaintextBytes) {
                return {
                    ok: false,
                    error: { kind: 'status', status: 400, message: `a plaintext has at most ${KEY_CALL_LIMITS.maxPlaintextBytes} bytes; encrypt larger data with a key of your own and that key with the Key` },
                };
            }
            const result = await call<{ ciphertext: string }>(key, 'encrypt', { plaintext: bytes.toString('base64'), ...(context === undefined ? {} : { context }) });
            return result.ok ? { ok: true, value: result.value.ciphertext } : result;
        },
        /** Decrypts what `encrypt` returned, given the same context. */
        async decrypt(key: string, ciphertext: string, context?: KeyContext): Promise<KeysResult<Uint8Array>> {
            const result = await call<{ plaintext: string }>(key, 'decrypt', { ciphertext, ...(context === undefined ? {} : { context }) });
            return result.ok ? { ok: true, value: new Uint8Array(Buffer.from(result.value.plaintext, 'base64')) } : result;
        },
        /** `decrypt` for a value that was text. */
        async decryptText(key: string, ciphertext: string, context?: KeyContext): Promise<KeysResult<string>> {
            const result = await this.decrypt(key, ciphertext, context);
            return result.ok ? { ok: true, value: Buffer.from(result.value).toString('utf8') } : result;
        },
    };
}
