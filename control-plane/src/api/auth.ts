/**
 * Who calls the public API (ARCHITECTURE.md, decision 64): a madAuth user,
 * with either
 *
 * - their session token, a JWT (ES256, `typ: madauth-session+jwt`, no
 *   audience) verified locally against madAuth's JWKS; a session may do
 *   everything the user may, or
 * - one of their API keys (`madauth_…`, opaque), which madAuth checks for us
 *   (`POST /auth/api-keys/verify`); a key may only do what its scopes allow,
 *   or
 * - an access token madAuth issued to `oup` through the device authorization
 *   grant (`typ: at+jwt`, `aud` the CLI's client ID, decision 87), verified
 *   locally like a session and allowed what a session is.
 *
 * The user is a madAuth identity (`usr_…`), which can be a Member of several
 * Accounts. An Account token (`oup_tok_…`, decision 144) is no madAuth
 * identity: the API looks it up itself (accounts/tokens.ts), and its caller
 * is an AccountTokenIdentity.
 */
import { createHash } from 'node:crypto';
import { type JWTVerifyGetKey, createLocalJWKSet, createRemoteJWKSet, decodeProtectedHeader, jwtVerify } from 'jose';
import type pg from 'pg';
import type { AccountTokenRole } from '@openupstream/sdk';
import { type Result, err, ok } from '../result.js';

export interface Identity {
    /** Tells a user apart from an Account token (`account-token`); absent means a user. */
    readonly kind?: 'user';
    /** madAuth's user id, e.g. `usr_…`. */
    readonly subject: string;
    readonly email: string | undefined;
    /** An API key's scopes; undefined for a session, which may do everything. */
    readonly scopes: readonly string[] | undefined;
    /** madAuth's id of the API key, the same for the key's life; only for an API key. */
    readonly apiKeyId?: string;
    /**
     * The roles madAuth's admins gave the user (its claims' `roles`), as the
     * signed token states them: a session carries them, an access token of
     * `oup` only if madAuth put claims into it; none for an API key.
     */
    readonly roles?: readonly string[];
}

/** madAuth's role for its admins, who are also the installation's (ADR-0008). */
export const ADMIN_ROLE = 'admin';

/** The roles in a token's madAuth claims (`{ claims: { roles: [...] } }`); empty without any. */
export const rolesOf = (payload: Record<string, unknown>): string[] => {
    const claims = payload['claims'];
    const roles = typeof claims === 'object' && claims !== null ? (claims as Record<string, unknown>)['roles'] : undefined;
    return Array.isArray(roles) ? roles.filter((role): role is string => typeof role === 'string') : [];
};

/** An Account token (decision 144): it belongs to one Account, with the developer role or only grants. */
export interface AccountTokenIdentity {
    readonly kind: 'account-token';
    readonly tokenId: string;
    readonly accountId: string;
    readonly role: AccountTokenRole | null;
}

/** Whoever makes a request: a madAuth user (session, `oup`'s access token or API key) or an Account token. */
export type Caller = Identity | AccountTokenIdentity;

export type AuthError =
    /** The token is not one we accept: 401. */
    | { readonly kind: 'invalid'; readonly reason: string }
    /** madAuth or its keys could not be reached: 503, so clients retry. */
    | { readonly kind: 'unavailable'; readonly reason: string }
    /** An Account token past its expiry: 401, with a hint to roll it. */
    | { readonly kind: 'expired'; readonly reason: string }
    /** An Account token used from an address outside its source ranges (decision 214): 403. */
    | { readonly kind: 'address'; readonly reason: string };

export type Authenticate = (token: string) => Promise<Result<Identity, AuthError>>;

export const SESSION_TOKEN_TYPE = 'madauth-session+jwt';
/** An OAuth access token as madAuth's OpenID Connect provider issues it (RFC 9068). */
export const ACCESS_TOKEN_TYPE = 'at+jwt';
export const API_KEY_PREFIX = 'madauth_';

/** jose's errors about fetching the JWKS, as opposed to about the token. */
const UNAVAILABLE = new Set(['ERR_JWKS_TIMEOUT', 'ERR_JOSE_GENERIC']);

const sessionError = (error: unknown): AuthError => {
    const code = error instanceof Error && 'code' in error ? String(error.code) : undefined;
    const reason = error instanceof Error ? error.message : String(error);
    // Not a jose error at all (fetch failed) or one about the JWKS itself.
    return code === undefined || UNAVAILABLE.has(code) ? { kind: 'unavailable', reason } : { kind: 'invalid', reason };
};

export function sessionVerifier(config: { readonly issuer: string; readonly keys: JWTVerifyGetKey }): Authenticate {
    return jwtVerifier(config.keys, { issuer: config.issuer, algorithms: ['ES256'], typ: SESSION_TOKEN_TYPE });
}

/**
 * Access tokens for the applications in `clientIds` (the CLI's): madAuth's
 * keys and issuer, `typ: at+jwt`, and one of them as the audience. Without
 * a client ID none is accepted.
 */
export function accessTokenVerifier(config: {
    readonly issuer: string;
    readonly keys: JWTVerifyGetKey;
    readonly clientIds: readonly string[];
}): Authenticate {
    return config.clientIds.length === 0
        ? async () => err({ kind: 'invalid', reason: 'no application may use access tokens here' })
        : jwtVerifier(config.keys, { issuer: config.issuer, algorithms: ['ES256'], typ: ACCESS_TOKEN_TYPE, audience: [...config.clientIds] });
}

function jwtVerifier(keys: JWTVerifyGetKey, options: Parameters<typeof jwtVerify>[2]): Authenticate {
    return (token) =>
        jwtVerify(token, keys, options).then(
            ({ payload }) =>
                typeof payload.sub === 'string' && payload.sub !== ''
                    ? ok({
                          subject: payload.sub,
                          email: typeof payload['email'] === 'string' ? payload['email'] : undefined,
                          scopes: undefined,
                          roles: rolesOf(payload),
                      })
                    : err({ kind: 'invalid', reason: 'token has no subject' } as const),
            (error: unknown) => err(sessionError(error)),
        );
}

/**
 * madAuth's JWKS from its in-cluster address, or, for tests and the dev
 * cluster before madAuth runs, a JWKS document inline.
 */
export const keysFrom = (source: { readonly jwksUrl?: string; readonly jwks?: string }): JWTVerifyGetKey =>
    source.jwksUrl !== undefined
        ? // madAuth signs with a new key right after a rotation; refetch soon
          // when a token names a key we do not have yet.
          createRemoteJWKSet(new URL(source.jwksUrl), { cooldownDuration: 5_000 })
        : createLocalJWKSet(JSON.parse(source.jwks ?? '{}'));

interface VerifiedKey {
    readonly user?: { readonly id?: unknown; readonly email?: unknown };
    readonly apiKey?: { readonly id?: unknown; readonly scopes?: unknown };
}

/** How long an answer from madAuth is reused, like madAuth's own verifier. */
export const API_KEY_CACHE_MS = 60_000;
const CACHE_LIMIT = 10_000;

/**
 * Asks madAuth (`madauthUrl`, its in-cluster address) whom an API key acts
 * for and which scopes count now; answers are reused for a minute, keyed by
 * the key's hash. A revoked key therefore works for at most a minute more.
 */
export function apiKeyVerifier(
    madauthUrl: string,
    { fetch: fetcher = fetch, now = Date.now }: { fetch?: typeof fetch; now?: () => number } = {},
): Authenticate {
    const cache = new Map<string, { identity: Identity; until: number }>();
    /** Checks under way, so concurrent requests with one key ask madAuth once. */
    const inFlight = new Map<string, Promise<Result<Identity, AuthError>>>();
    const check = async (key: string, hash: string): Promise<Result<Identity, AuthError>> => {
        const response = await fetcher(new URL('/auth/api-keys/verify', madauthUrl), {
            method: 'POST',
            headers: { authorization: `Bearer ${key}` },
            signal: AbortSignal.timeout(5_000),
        }).then(
            (value) => ok(value),
            (error: unknown) => err({ kind: 'unavailable', reason: error instanceof Error ? error.message : String(error) } as const),
        );
        if (!response.ok) {
            return response;
        }
        if (response.value.status === 401) {
            cache.delete(hash);
            return err({ kind: 'invalid', reason: 'madAuth does not know this API key' });
        }
        const body = (await response.value.json().catch(() => undefined)) as VerifiedKey | undefined;
        const subject = body?.user?.id;
        const scopes = body?.apiKey?.scopes;
        if (response.value.status !== 200 || typeof subject !== 'string' || !Array.isArray(scopes)) {
            return err({ kind: 'unavailable', reason: `madAuth answered ${response.value.status}` });
        }
        const keyId = body?.apiKey?.id;
        const identity: Identity = {
            subject,
            email: typeof body?.user?.email === 'string' ? body.user.email : undefined,
            scopes: scopes.filter((scope): scope is string => typeof scope === 'string'),
            ...(typeof keyId === 'string' && keyId !== '' ? { apiKeyId: keyId } : {}),
        };
        if (cache.size >= CACHE_LIMIT) {
            cache.clear();
        }
        cache.set(hash, { identity, until: now() + API_KEY_CACHE_MS });
        return ok(identity);
    };
    return async (key) => {
        const hash = createHash('sha256').update(key).digest('hex');
        const cached = cache.get(hash);
        if (cached !== undefined && cached.until > now()) {
            return ok(cached.identity);
        }
        const pending = inFlight.get(hash) ?? check(key, hash).finally(() => inFlight.delete(hash));
        inFlight.set(hash, pending);
        return pending;
    };
}

/** The JWT's `typ` header, or undefined when the token is no JWT. */
const typeOf = (token: string): string | undefined => {
    try {
        return decodeProtectedHeader(token).typ;
    } catch {
        return undefined;
    }
};

/**
 * API keys go to madAuth, access tokens (by their `typ`) to `accessTokens`,
 * everything else is taken for a session token.
 */
export const madauthAuthenticator =
    (sessions: Authenticate, apiKeys: Authenticate, accessTokens?: Authenticate): Authenticate =>
    (token) =>
        token.startsWith(API_KEY_PREFIX)
            ? apiKeys(token)
            : accessTokens !== undefined && typeOf(token) === ACCESS_TOKEN_TYPE
              ? accessTokens(token)
              : sessions(token);

/**
 * The Accounts whose Projects the madAuth user may act on: those where
 * their Member has a role (decision 138); a Member without one reaches
 * only what their grants give (grantsOf). Their Member rows take
 * the e-mail address the user has in madAuth now, so a changed address
 * reaches them with the user's next request.
 */
export async function accountsOf(pool: pg.Pool, identity: Pick<Identity, 'subject' | 'email'>): Promise<string[]> {
    const { rows } = await pool.query<{ account_id: string }>(
        `with refreshed as (
             update members set email = $2 where auth_subject = $1 and $2::text is not null and email <> $2
         )
         select account_id from members where auth_subject = $1 and role is not null order by account_id`,
        [identity.subject, identity.email ?? null],
    );
    return rows.map((row) => row.account_id);
}
