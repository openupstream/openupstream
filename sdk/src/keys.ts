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
import { KEYS_TOKEN_FILE_ENV, KEYS_URL_ENV } from './internal.js';
import { KEY_CALL_LIMITS } from './model.js';
import { type PodCallError, type PodCallOptions, type PodCallResult, podCaller } from './pod.js';

/** Strings given with a value when it is encrypted, which must be given again, equal, to decrypt it. Not secret, and recorded. */
export type KeyContext = Readonly<Record<string, string>>;

/** `status`: 403 without a grant for the operation, 404 for no such Key, 400 for what cannot be decrypted, 429 above the rate limit, … */
export type KeysError = PodCallError;
export type KeysResult<T> = PodCallResult<T>;
export type KeysOptions = PodCallOptions;

/** The client for the key API of the container it runs in. */
export function keys(options: KeysOptions = {}) {
    const post = podCaller(
        { urlEnv: KEYS_URL_ENV, tokenFileEnv: KEYS_TOKEN_FILE_ENV, missing: 'this Service or Job has no grant on a Key (oup key grant)', timeoutMs: 10_000 },
        options,
    );
    const call = <T>(key: string, operation: 'encrypt' | 'decrypt', body: unknown): Promise<KeysResult<T>> => post<T>(`/v1/keys/${encodeURIComponent(key)}/${operation}`, body);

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
