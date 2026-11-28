/**
 * keys: what the demo's Service serves (ARCHITECTURE.md, "Keys"). It stores
 * a password per user, encrypted with a Key of its Project, and cannot read
 * one back: its grant is `encrypt`. The `reveal` Job, with `decrypt`, can.
 *
 * The store and the key client are given, so this is tested without a
 * Database or a platform.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readBody, send, sendJson } from '../shared/http.js';

/** One stored password: who it is for and its ciphertext, never the value. */
export interface Entry {
    readonly user: string;
    readonly ciphertext: string;
    readonly storedAt: string;
}

export interface Store {
    readonly put: (user: string, ciphertext: string) => Promise<void>;
    readonly get: (user: string) => Promise<Entry | undefined>;
    readonly list: () => Promise<readonly Entry[]>;
}

type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: { readonly kind: string; readonly status?: number; readonly message: string } };

/** The two calls of `@openupstream/sdk/keys` the demo uses. */
export interface KeyClient {
    readonly encrypt: (key: string, plaintext: string, context: Record<string, string>) => Promise<Outcome<string>>;
    readonly decryptText: (key: string, ciphertext: string, context: Record<string, string>) => Promise<Outcome<string>>;
}

export const USER = /^[a-z0-9][a-z0-9._-]{0,62}$/;
export const MAX_BODY_BYTES = 8 * 1024;
export const MAX_PASSWORD_BYTES = 1024;

/** The input of `POST /api/passwords`, or what is wrong with it. */
export const parseInput = (text: string): { readonly user: string; readonly password: string } | string => {
    // JSON.parse has no non-throwing form; this turns its throw into a value right here.
    const parsed: unknown = (() => {
        try {
            return JSON.parse(text);
        } catch {
            return undefined;
        }
    })();
    if (typeof parsed !== 'object' || parsed === null) {
        return 'expected {"user": "…", "password": "…"}';
    }
    const { user, password } = parsed as { user?: unknown; password?: unknown };
    if (typeof user !== 'string' || !USER.test(user)) {
        return 'user: lowercase letters, digits, dots, hyphens and underscores, at most 63';
    }
    if (typeof password !== 'string' || password === '' || Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
        return `password: text of 1 to ${MAX_PASSWORD_BYTES} bytes`;
    }
    return { user, password };
};

/** A ciphertext as the list shows it: which Key version encrypted it, not the data. */
export const shortCiphertext = (ciphertext: string): string => ciphertext.split('.').slice(0, 3).join('.') + '.…';

/** The status to pass on when the platform refused: its own for a 4xx, else 502. */
const refusalStatus = (error: { readonly status?: number }): number => (error.status !== undefined && error.status >= 400 && error.status < 500 ? error.status : 502);

const PAGE = `<!doctype html><meta charset="utf-8"><title>keys demo</title>
<h1>keys demo</h1>
<p>This Service may only <strong>encrypt</strong> with its Project's Key. It stores what it encrypted and cannot read it back; the Job <code>reveal</code> can.</p>
<form onsubmit="event.preventDefault();fetch('/api/passwords',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({user:this.user.value,password:this.password.value})}).then(r=>r.json()).then(j=>{out.textContent=JSON.stringify(j,null,2)})">
<input name="user" placeholder="user" required> <input name="password" type="password" placeholder="password" required> <button>Store</button></form>
<pre id="out"></pre>`;

/**
 * `GET /` a form; `POST /api/passwords` stores one; `GET /api/passwords`
 * lists who has one; `POST /api/passwords/<user>/reveal` asks the platform
 * to decrypt it, which it refuses this Service; `GET /healthz`.
 */
export function vaultHandler(deps: { readonly store: Store; readonly keys: KeyClient; readonly keyName: string }) {
    const { store, keys, keyName } = deps;
    return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
        const { pathname } = new URL(request.url ?? '/', 'http://demo');
        const reveal = /^\/api\/passwords\/([^/]+)\/reveal$/.exec(pathname);
        if (request.method === 'GET' && pathname === '/healthz') {
            return send(response, 200, 'ok');
        }
        if (request.method === 'GET' && pathname === '/') {
            return send(response, 200, PAGE, 'text/html; charset=utf-8');
        }
        if (request.method === 'GET' && pathname === '/api/passwords') {
            const entries = await store.list();
            return sendJson(response, 200, entries.map((entry) => ({ user: entry.user, ciphertext: shortCiphertext(entry.ciphertext), storedAt: entry.storedAt })));
        }
        if (request.method === 'POST' && pathname === '/api/passwords') {
            const body = await readBody(request, MAX_BODY_BYTES);
            const input = body === undefined ? 'a body of at most 8 KiB' : parseInput(body);
            if (typeof input === 'string') {
                return sendJson(response, body === undefined ? 413 : 400, { error: input });
            }
            // The user is the context: this ciphertext decrypts for this user's row and no other.
            const encrypted = await keys.encrypt(keyName, input.password, { user: input.user });
            if (!encrypted.ok) {
                return sendJson(response, refusalStatus(encrypted.error), { error: `the platform did not encrypt: ${encrypted.error.message}` });
            }
            await store.put(input.user, encrypted.value);
            return sendJson(response, 201, { user: input.user, ciphertext: shortCiphertext(encrypted.value) });
        }
        if (request.method === 'POST' && reveal?.[1] !== undefined) {
            const entry = await store.get(reveal[1]);
            if (entry === undefined) {
                return sendJson(response, 404, { error: 'no password stored for that user' });
            }
            const decrypted = await keys.decryptText(keyName, entry.ciphertext, { user: entry.user });
            // With the grant this demo is meant to have, the platform answers 403 here.
            return decrypted.ok
                ? sendJson(response, 200, { user: entry.user, password: decrypted.value, note: 'this Service has a decrypt grant; the demo expects it to have encrypt only' })
                : sendJson(response, refusalStatus(decrypted.error), { error: `the platform did not decrypt: ${decrypted.error.message}` });
        }
        return send(response, 404, 'not found');
    };
}

/** What the `reveal` Job prints per entry: that it could read the password, not the password. */
export const revealed = (user: string, password: string): string => `${user}: ${password.length} characters, starting with ${JSON.stringify(password.slice(0, 1))}`;
