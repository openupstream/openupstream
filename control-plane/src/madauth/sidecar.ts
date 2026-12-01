/**
 * The madAuth sidecar (ARCHITECTURE.md, decision 63): a second container in
 * the madAuth pod, from the control plane's image. madAuth only calls https
 * or localhost URLs, so what it needs from openupstream is served here, on
 * 127.0.0.1:
 *
 * - `GET /api-key-scopes`: the scopes an API key can have
 *   (API_KEY_SCOPES_URL);
 * - `POST /webhooks`: madAuth's webhook (WEBHOOK_URL). E-mails are handed to
 *   the configured sender; without one they are refused, so a sign-up fails
 *   visibly instead of waiting for an e-mail that never comes.
 *   `user.signing_up`, which madAuth sends before it creates a user when
 *   WEBHOOK_EVENTS lists it, is answered by the sign-up policy: while
 *   sign-up is closed (decision 86) only allowed addresses get in, and
 *   addresses with a pending invitation (decision 142), which the control
 *   plane's internal API is asked about.
 *   `user.deleted` and `user.api_key_revoked` are passed on to the control
 *   plane's internal API (madauth/events.ts): answered at once, tried in
 *   the background. Other events are acknowledged.
 */
import { WEBHOOK_TOLERANCE_SECONDS, verifyWebhook } from '@madauth/server/webhook';
import { API_KEY_SCOPES } from '@openupstream/sdk';
import { Hono } from 'hono';
import type { Result } from '../result.js';
import { type ControlPlaneCall, callFor } from './events.js';

/** What madAuth reads at API_KEY_SCOPES_URL (its docs/api-keys.md). */
export const apiKeyScopes = {
    scopes: [
        {
            name: API_KEY_SCOPES.read,
            description: 'Read your Accounts, Projects and Databases',
            endpoints: ['GET /v1/*'],
        },
        {
            name: API_KEY_SCOPES.write,
            description: 'Everything your user may do: create, change and delete',
            endpoints: ['GET /v1/*', 'POST /v1/*', 'DELETE /v1/*'],
        },
    ],
};

/** An e-mail madAuth asks us to send: `email.send_*` with its data. */
export interface MailRequest {
    readonly type: string;
    readonly to: string;
    readonly data: Readonly<Record<string, unknown>>;
}

export type SendMail = (mail: MailRequest) => Promise<Result<void, string>>;

/** A webhook call's body, `{ type, data }`, or undefined when it is not one. */
const parseCall = (body: string): { type: string; data: Record<string, unknown> } | undefined => {
    const parsed: unknown = (() => {
        try {
            return JSON.parse(body);
        } catch {
            return undefined;
        }
    })();
    if (typeof parsed !== 'object' || parsed === null || !('type' in parsed) || typeof parsed.type !== 'string') {
        return undefined;
    }
    const data = 'data' in parsed && typeof parsed.data === 'object' && parsed.data !== null ? parsed.data : {};
    return { type: parsed.type, data: data as Record<string, unknown> };
};

/**
 * Who may sign up (ARCHITECTURE.md, decision 86). Open by default; the
 * hosted service is closed until it can invoice, except for `allow`:
 * lowercased addresses (`dora@example.com`) and domains (`@example.com`).
 */
export type SignupPolicy =
    | { readonly open: true }
    | { readonly open: false; readonly allow: readonly string[]; readonly message: string };

export const DEFAULT_SIGNUP_MESSAGE = 'Sign-up is closed for now.';

/** SIGNUP_ALLOW: comma-separated addresses and `@domains`, case-insensitive. */
export const signupAllowList = (value: string): string[] =>
    value
        .split(',')
        .map((entry) => entry.trim().toLowerCase())
        .filter((entry) => entry !== '');

/** Whether `email` may sign up; without an address, only while sign-up is open. */
export const signupAllowed = (policy: SignupPolicy, email: unknown): boolean => {
    if (policy.open) {
        return true;
    }
    if (typeof email !== 'string' || !email.includes('@')) {
        return false;
    }
    const address = email.trim().toLowerCase();
    const domain = address.slice(address.lastIndexOf('@'));
    return policy.allow.includes(address) || policy.allow.includes(domain);
};

export interface SidecarDeps {
    readonly webhookSecret: string;
    /** undefined: no mail sender configured; e-mails are refused. */
    readonly sendMail: SendMail | undefined;
    /** Open when not given. */
    readonly signup?: SignupPolicy;
    readonly log: (entry: Record<string, unknown>) => void;
    /**
     * Starts passing an event on to the control plane in the background
     * (madauth/events.ts, deliver). undefined: no control plane configured
     * (CONTROL_PLANE_URL), the events are only logged.
     */
    readonly forward?: ((call: ControlPlaneCall) => void) | undefined;
    /** Milliseconds, like Date.now. */
    readonly now?: () => number;
    /**
     * Whether an address has a pending invitation (decision 142), asked
     * while sign-up is closed for an address the allow-list does not name;
     * false when the control plane cannot be asked. undefined: no control
     * plane configured, only the allow-list counts.
     */
    readonly invited?: ((email: string) => Promise<boolean>) | undefined;
}

export function createSidecar(deps: SidecarDeps): Hono {
    const app = new Hono();
    const now = deps.now ?? Date.now;
    const signup = deps.signup ?? { open: true };
    /**
     * webhook-ids seen within the tolerance window: a signed call is only
     * valid that long, so remembering it that long refuses every replay.
     */
    const seen = new Map<string, number>();
    const firstTime = (id: string): boolean => {
        const expired = now() - WEBHOOK_TOLERANCE_SECONDS * 2000;
        for (const [key, at] of seen) {
            if (at < expired) {
                seen.delete(key);
            }
        }
        if (seen.has(id)) {
            return false;
        }
        seen.set(id, now());
        return true;
    };

    app.get('/api-key-scopes', (c) => c.json(apiKeyScopes));

    app.post('/webhooks', async (c) => {
        const body = await c.req.text();
        // madAuth's own check (Standard Webhooks), the version of the image it runs.
        if (!verifyWebhook(deps.webhookSecret, c.req.raw.headers, body, { now: now() })) {
            deps.log({ msg: 'madauth webhook: bad signature' });
            return c.body(null, 401);
        }
        if (!firstTime(c.req.header('webhook-id') ?? '')) {
            deps.log({ msg: 'madauth webhook: replayed call refused', id: c.req.header('webhook-id') });
            return c.body(null, 409);
        }
        const parsed = parseCall(body);
        if (parsed === undefined) {
            deps.log({ msg: 'madauth webhook: body is not {type, data}' });
            return c.json({ error: 'malformed call' }, 400);
        }
        const { type, data } = parsed;
        if (type === 'user.signing_up') {
            // madAuth refuses on `allow: false` and shows `message` to whoever tried.
            if (signup.open || signupAllowed(signup, data['email'])) {
                return c.json({ allow: true });
            }
            const email = data['email'];
            if (deps.invited !== undefined && typeof email === 'string' && email.includes('@') && (await deps.invited(email))) {
                deps.log({ msg: 'madauth webhook: sign-up allowed while closed, the address is invited', method: data['method'] });
                return c.json({ allow: true });
            }
            // The address is personal data; the log only needs the fact.
            deps.log({ msg: 'madauth webhook: sign-up refused, sign-up is closed', method: data['method'] });
            return c.json({ allow: false, message: signup.message });
        }
        const call = callFor(type, data);
        if (call === 'malformed') {
            deps.log({ msg: 'madauth webhook: event without the ids it needs, ignored', type });
            return c.json({ error: 'malformed event' }, 400);
        }
        if (call !== undefined) {
            if (deps.forward === undefined) {
                deps.log({ msg: 'madauth webhook: not passed on, no control plane configured', type });
                return c.body(null, 204);
            }
            deps.forward(call);
            return c.body(null, 202);
        }
        if (!type.startsWith('email.send_')) {
            // Events (user.*) and anything newer: acknowledged, nothing to do yet.
            return c.body(null, 204);
        }
        if (deps.sendMail === undefined || typeof data['to'] !== 'string') {
            deps.log({ msg: 'madauth webhook: no mail sender, e-mail refused', type });
            return c.json({ error: 'e-mail is not configured' }, 503);
        }
        const sent = await deps.sendMail({ type, to: data['to'], data });
        if (!sent.ok) {
            deps.log({ msg: 'madauth webhook: e-mail not sent', type, error: sent.error });
            return c.json({ error: 'e-mail not sent' }, 503);
        }
        return c.body(null, 200);
    });

    return app;
}

/**
 * For the dev cluster only (MAIL=log): the e-mail, its link and its code go
 * to the log instead of a mailbox.
 */
export const logMail =
    (log: (entry: Record<string, unknown>) => void): SendMail =>
    async (mail) => {
        log({ msg: 'e-mail (not sent: MAIL=log)', type: mail.type, to: mail.to, link: mail.data['link'], code: mail.data['code'] });
        return { ok: true, value: undefined };
    };
