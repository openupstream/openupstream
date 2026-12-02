/**
 * Trust rules for CI (ARCHITECTURE.md, decision 234; ADR-0024): an Account
 * token without a secret names the CI runs it trusts, and such a run
 * exchanges its OIDC ID token for a secret valid 15 minutes.
 *
 * Two issuers only, fixed here: GitHub Actions and GitLab.com. Their keys
 * are fetched from these addresses alone, never from one a customer
 * names. A GitHub rule also pins the repository owner's numeric id, looked
 * up when the rule is made, so a deleted owner's name registered again by
 * someone else matches nothing; GitLab rules match the project's path, as
 * PyPI's trusted publishers do.
 */
import { CI_ISSUERS, type CiIssuer, type TrustRule, type TrustRuleInput } from '@openupstream/sdk';
import { type JWTPayload, type JWTVerifyGetKey, createRemoteJWKSet, decodeJwt, errors, jwtVerify } from 'jose';
import { type Result, err, ok } from '../result.js';

/** How long the secret an exchange hands out works. */
export const EXCHANGED_SECRET_LIFETIME = '15 minutes';

/** The `iss` of each issuer's ID tokens and where its keys are. */
export const ISSUERS: Readonly<Record<CiIssuer, { readonly iss: string; readonly jwks: string }>> = {
    github: { iss: 'https://token.actions.githubusercontent.com', jwks: 'https://token.actions.githubusercontent.com/.well-known/jwks' },
    gitlab: { iss: 'https://gitlab.com', jwks: 'https://gitlab.com/oauth/discovery/keys' },
};

/** What a verified ID token says about its run, the same fields for every issuer. */
export interface CiClaims {
    readonly issuer: CiIssuer;
    /** `owner/repo` on GitHub, the project's path (`group/sub/project`) on GitLab; lowercased. */
    readonly repository: string;
    /** GitHub's `repository_owner_id`; null on GitLab. */
    readonly ownerId: string | null;
    /** The branch the run is for; null for a tag or a pull request's merge ref. */
    readonly branch: string | null;
    /** The deployment environment of the job; null without one. */
    readonly environment: string | null;
}

export type CiTokenError =
    /** Not an ID token of ours to accept: 401. */
    | { readonly kind: 'invalid'; readonly reason: string }
    /** The issuer's keys could not be fetched: 503. */
    | { readonly kind: 'unavailable'; readonly reason: string };

export interface CiTokenDeps {
    readonly keys: Readonly<Record<CiIssuer, JWTVerifyGetKey>>;
    /** GitHub's numeric id of a user or organization, by its login; not-found when there is none. */
    readonly githubOwnerId: (owner: string) => Promise<Result<string, 'not-found' | 'unavailable'>>;
}

const string = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/** decodeJwt only throws; this answers undefined for what is no JWT, as cli/src/json.ts does for JSON. */
const decodeUnverified = (token: string): JWTPayload | undefined => {
    try {
        return decodeJwt(token);
    } catch {
        return undefined;
    }
};

/** The issuer an unverified token claims, to pick its keys; the signature check confirms it. */
const issuerOf = (token: string): CiIssuer | undefined => {
    const iss = string(decodeUnverified(token)?.iss);
    return CI_ISSUERS.find((issuer) => ISSUERS[issuer].iss === iss);
};

/** The fields a rule is matched on, from a verified payload. */
export const claimsOf = (issuer: CiIssuer, payload: Readonly<Record<string, unknown>>): Result<CiClaims, string> => {
    const environment = string(payload['environment']);
    if (issuer === 'github') {
        const repository = string(payload['repository']);
        const ownerId = string(payload['repository_owner_id']);
        const ref = string(payload['ref']);
        if (repository === null || ownerId === null) {
            return err('the ID token names no repository and owner');
        }
        return ok({
            issuer,
            repository: repository.toLowerCase(),
            ownerId,
            branch: ref?.startsWith('refs/heads/') === true ? ref.slice('refs/heads/'.length) : null,
            environment,
        });
    }
    const repository = string(payload['project_path']);
    if (repository === null) {
        return err('the ID token names no project');
    }
    const ref = string(payload['ref']);
    return ok({ issuer, repository: repository.toLowerCase(), ownerId: null, branch: payload['ref_type'] === 'branch' ? ref : null, environment });
};

/** Checks an ID token's issuer, signature, audience and lifetime, and reads its claims. */
export async function verifyCiToken(token: string, audience: string, deps: Pick<CiTokenDeps, 'keys'>): Promise<Result<CiClaims, CiTokenError>> {
    const issuer = issuerOf(token);
    if (issuer === undefined) {
        return err({ kind: 'invalid', reason: `not an ID token of ${CI_ISSUERS.map((name) => ISSUERS[name].iss).join(' or ')}` });
    }
    const verified = await jwtVerify(token, deps.keys[issuer], { issuer: ISSUERS[issuer].iss, audience, clockTolerance: 30 }).then(
        (result) => ok(result.payload),
        (error: unknown) => err(error),
    );
    if (!verified.ok) {
        const error = verified.error;
        if (error instanceof errors.JWKSTimeout || (error instanceof errors.JOSEError && error.code === 'ERR_JOSE_GENERIC') || !(error instanceof errors.JOSEError)) {
            return err({ kind: 'unavailable', reason: `cannot fetch the keys of ${ISSUERS[issuer].iss}: ${error instanceof Error ? error.message : String(error)}` });
        }
        if (error instanceof errors.JWTClaimValidationFailed && error.claim === 'aud') {
            return err({ kind: 'invalid', reason: `the ID token's audience must be ${audience}` });
        }
        return err({ kind: 'invalid', reason: error instanceof errors.JWTExpired ? 'the ID token has expired' : `the ID token is not valid: ${error.message}` });
    }
    const claims = claimsOf(issuer, verified.value);
    return claims.ok ? claims : err({ kind: 'invalid', reason: claims.error });
}

/** Whether a rule trusts the run: same issuer and repository, the owner's id on GitHub, and its branch and environment when it names them. */
export const ruleMatches = (rule: TrustRule, claims: CiClaims): boolean =>
    rule.issuer === claims.issuer &&
    rule.repository === claims.repository &&
    (rule.issuer !== 'github' || rule.ownerId === claims.ownerId) &&
    (rule.branch === null || rule.branch === claims.branch) &&
    (rule.environment === null || rule.environment === claims.environment);

/** Why no rule matched, in the run's own terms, for the 403. */
export const describeClaims = (claims: CiClaims): string =>
    `${claims.issuer} repository ${claims.repository}, ${claims.branch === null ? 'no branch' : `branch ${claims.branch}`}, ${claims.environment === null ? 'no environment' : `environment ${claims.environment}`}`;

/**
 * A GitHub repository is `owner/name`; a GitLab project's path has a group
 * and one or more more parts. Both as their sites allow, lowercased.
 */
const GITHUB_REPOSITORY = /^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9._-]{1,100}$/;
const GITLAB_PROJECT = /^[a-z0-9_.][a-z0-9_.-]*(?:\/[a-z0-9_.][a-z0-9_.-]*)+$/;
/** Branch names as git allows them, without the characters a shell or a ref spec would trip over. */
const BRANCH = /^(?!\/|.*\/\/|.*\/$|.*\.\.|.*@\{)[A-Za-z0-9._/-]{1,255}$/;
const ENVIRONMENT = /^[A-Za-z0-9 _.-]{1,255}$/;

/** A rule as an owner typed it, checked; the GitHub owner's id is looked up by the caller. */
export const normalizedRule = (input: {
    readonly issuer: TrustRuleInput['issuer'];
    readonly repository: string;
    readonly branch?: string | null | undefined;
    readonly environment?: string | null | undefined;
}): Result<Omit<TrustRule, 'ownerId'>, string> => {
    const repository = input.repository.toLowerCase();
    if (!(input.issuer === 'github' ? GITHUB_REPOSITORY : GITLAB_PROJECT).test(repository)) {
        return err(input.issuer === 'github' ? `not a GitHub repository: ${input.repository} (owner/name)` : `not a GitLab project path: ${input.repository} (group/project)`);
    }
    if (input.branch != null && !BRANCH.test(input.branch)) {
        return err(`not a branch name: ${input.branch}`);
    }
    if (input.environment != null && !ENVIRONMENT.test(input.environment)) {
        return err(`not an environment name: ${input.environment}`);
    }
    return ok({ issuer: input.issuer, repository, branch: input.branch ?? null, environment: input.environment ?? null });
};

/** The real issuers' keys and GitHub's public API. */
export const ciTokenDeps = (fetcher: typeof fetch = fetch): CiTokenDeps => ({
    keys: {
        github: createRemoteJWKSet(new URL(ISSUERS.github.jwks), { cooldownDuration: 30_000 }),
        gitlab: createRemoteJWKSet(new URL(ISSUERS.gitlab.jwks), { cooldownDuration: 30_000 }),
    },
    githubOwnerId: async (owner) => {
        const response = await fetcher(`https://api.github.com/users/${encodeURIComponent(owner)}`, {
            headers: { accept: 'application/vnd.github+json', 'user-agent': 'openupstream-control-plane' },
            signal: AbortSignal.timeout(10_000),
        }).catch(() => undefined);
        if (response === undefined || (!response.ok && response.status !== 404)) {
            return err('unavailable');
        }
        if (response.status === 404) {
            return err('not-found');
        }
        const id = ((await response.json().catch(() => ({}))) as Record<string, unknown>)['id'];
        return typeof id === 'number' ? ok(String(id)) : err('unavailable');
    },
});
