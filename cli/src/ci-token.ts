/**
 * Signing in from CI without a stored secret (ARCHITECTURE.md, decision
 * 234): with `OUP_ACCOUNT_TOKEN_ID` set, `oup` takes the run's OIDC ID
 * token, with the API's origin as its audience, and exchanges it for a
 * secret of that Account token, valid 15 minutes, which the API hands out
 * only to a run the token's trust rules name.
 *
 * The ID token comes from `OUP_ID_TOKEN` when set (GitLab CI's `id_tokens`,
 * or any CI), else from GitHub Actions' token endpoint, which a job with
 * `permissions: id-token: write` has.
 */
import { type Result, err, ok } from './result.js';

type Env = Readonly<Record<string, string | undefined>>;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What an exchange may need from outside, replaceable in tests. */
export interface CiDeps {
    readonly fetch?: typeof fetch;
}

/** The run's ID token for `audience`: OUP_ID_TOKEN, or GitHub Actions'. */
export async function ciIdToken(env: Env, audience: string, { fetch: fetcher = fetch }: CiDeps = {}): Promise<Result<string, string>> {
    const given = env['OUP_ID_TOKEN'];
    if (given !== undefined && given !== '') {
        return ok(given);
    }
    const url = env['ACTIONS_ID_TOKEN_REQUEST_URL'];
    const requestToken = env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'];
    if (url === undefined || url === '' || requestToken === undefined || requestToken === '') {
        return err(
            `OUP_ACCOUNT_TOKEN_ID is set, but this run has no ID token: on GitHub Actions give the job "permissions: id-token: write"; ` +
                `elsewhere put one with the audience ${audience} into OUP_ID_TOKEN (GitLab CI: id_tokens)`,
        );
    }
    const request = new URL(url);
    request.searchParams.set('audience', audience);
    const response = await fetcher(request, { headers: { authorization: `Bearer ${requestToken}` }, signal: AbortSignal.timeout(15_000) }).then(
        (answer) => ok(answer),
        (error: unknown) => err(messageOf(error)),
    );
    if (!response.ok) {
        return err(`cannot get the run's ID token from GitHub Actions: ${response.error}`);
    }
    const body = (await response.value.json().catch(() => ({}))) as Record<string, unknown>;
    const value = body['value'];
    return response.value.ok && typeof value === 'string' && value !== ''
        ? ok(value)
        : err(`GitHub Actions answered ${response.value.status} without an ID token`);
}

/** A secret of the Account token `OUP_ACCOUNT_TOKEN_ID`, for this run's ID token. */
export async function exchangeCiToken(env: Env, apiUrl: string, deps: CiDeps = {}): Promise<Result<string, string>> {
    const fetcher = deps.fetch ?? fetch;
    const audience = new URL(apiUrl).origin;
    const idToken = await ciIdToken(env, audience, deps);
    if (!idToken.ok) {
        return idToken;
    }
    const response = await fetcher(`${apiUrl.replace(/\/$/, '')}/v1/account-tokens/exchange`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accountTokenId: env['OUP_ACCOUNT_TOKEN_ID'], idToken: idToken.value }),
        signal: AbortSignal.timeout(15_000),
    }).then(
        (answer) => ok(answer),
        (error: unknown) => err(messageOf(error)),
    );
    if (!response.ok) {
        return err(`cannot reach ${apiUrl}: ${response.error}`);
    }
    const body = (await response.value.json().catch(() => ({}))) as Record<string, unknown>;
    const secret = body['secret'];
    if (response.value.ok && typeof secret === 'string') {
        return ok(secret);
    }
    const reason = typeof body['error'] === 'string' ? body['error'] : `status ${response.value.status}`;
    return err(`the API gave this run no secret for OUP_ACCOUNT_TOKEN_ID: ${reason}`);
}
