# ADR-0024: Trust rules for CI

Date: 2026-12-01
Status: accepted

## Context

Decision 145 ([ADR-0006](0006-invitations-roles-account-tokens.md))
designed trust rules and left them for after the static Account tokens: a
CI run proves who it is with the OIDC ID token its CI system signs, and
gets a short-lived credential for it, so no secret is stored in CI. The
deploy action (decision 229, [ADR-0023](0023-deploy-from-git-in-the-customers-ci.md))
made this the next step: until now it needed an Account token's secret in
a repository secret, which can leak and stops working when the token
expires after at most a year.

The same model is used elsewhere:

- [npm trusted publishing](https://docs.npmjs.com/trusted-publishers):
  a package names a GitHub repository, its workflow file and optionally an
  environment; no token, no expiry.
- [PyPI trusted publishers](https://docs.pypi.org/trusted-publishers/):
  GitHub, GitLab.com, Google and ActiveState only, not self-managed GitLab;
  for GitHub it stores the repository owner's numeric id when the
  publisher is configured and checks it at every exchange, so a deleted
  owner's name registered again by someone else matches nothing
  ([internals](https://docs.pypi.org/trusted-publishers/internals/)). For
  GitLab it matches the namespace's name, which has no such defense.
- AWS IAM roles and GCP workload identity federation: any OIDC issuer,
  with conditions on arbitrary claims; easy to get too broad.

## Decision

- **A token is one kind or the other.** An Account token is created
  either with an expiry and a secret, as before, or with trust rules: then
  it has no secret and no expiry. Revoking it, or replacing its rules,
  stops it. Its role, grants and source ranges work as for any token. A
  roll of such a token is refused (409), and trust rules cannot be given
  to a token with a secret (409).
- **Two issuers, fixed in code**: GitHub Actions
  (`https://token.actions.githubusercontent.com`) and GitLab.com
  (`https://gitlab.com`). The control plane fetches keys from these two
  addresses only, never from one a customer names. Self-managed GitLab,
  Forgejo or Buildkite keep a token with a secret until an issuer is
  added in code; an installation setting for more issuers is possible
  later without a change to the data model.
- **A rule** names its issuer and repository (`owner/repo` on GitHub, the
  project's path on GitLab.com, lowercased), and optionally a branch and a
  deployment environment. A run matches when the issuer and repository
  are the same, the branch is the rule's if it names one (from `ref`
  `refs/heads/<branch>` on GitHub, `ref` with `ref_type` `branch` on
  GitLab; a tag or a pull request has none), and so is the environment.
  At most 10 rules per token; any one of them suffices.
- **GitHub rules pin the owner's numeric id.** When a rule is made, the
  control plane asks `https://api.github.com/users/<owner>` (public, no
  token, so private repositories work too) for the owner's id and stores
  it; every exchange checks `repository_owner_id` against it. A rule for
  an owner GitHub does not know is refused (400); when GitHub cannot be
  asked, 503. Moving the repository to another owner needs a new rule.
  GitLab rules match the path only, as PyPI's do.
- **The exchange**: `POST /v1/account-tokens/exchange` with the token's id
  and the run's ID token, no other credential. The ID token's audience
  must be the installation's API origin (`https://<PLATFORM_DOMAIN>`),
  its signature, issuer and lifetime valid (30 s clock tolerance). The
  answer is a random `oup_tok_` secret stored hashed in
  `account_token_secrets` with `valid_until` 15 minutes on, so every
  request with it goes through the existing check: revocation stops it at
  once, the token's role and grants apply, its source ranges hold (the
  exchange itself too). Each exchange deletes the token's secrets that
  have run out, so a token keeps only those of the last 15 minutes. The
  token's id is needed: it says which token's rules to check, and is not
  a secret.
- **Clients**: `oup` exchanges by itself when `OUP_ACCOUNT_TOKEN_ID` is
  set and `OUP_API_KEY` is not, on every run of a command, from
  `OUP_ID_TOKEN` (GitLab CI's `id_tokens`, or any CI) or GitHub Actions'
  token endpoint (`permissions: id-token: write`). The deploy action takes
  `token-id` and exchanges before every call of `oup`, with `curl` and
  `jq`, so it works with the `oup` it pins today and a long build or
  rollout never outlives a secret. `oup token create <name> --github
  <owner/repo> [--branch] [--environment]` (or `--gitlab`) makes such a
  token and prints its id; `oup token trust` replaces its rule; `oup token
  list` and the dashboard show the rules.

## Consequences

- CI stores no secret: a repository that leaks its settings leaks only a
  token id, which works for no other repository, branch or environment.
- No yearly expiry for CI, and no expiry e-mail for these tokens: an
  owner who wants a token to stop revokes it.
- The control plane reaches `token.actions.githubusercontent.com`,
  `gitlab.com` and `api.github.com`. Their keys are cached; an issuer that
  cannot be reached makes exchanges answer 503 until it can.
- A row per CI run in `account_token_secrets`, deleted with the token's
  next exchange; a token that is never exchanged for again keeps at most
  its last runs' rows, long expired, until it is revoked.
- GitLab rules can be taken over by whoever registers a deleted group's
  name, as on PyPI. Pinning GitLab's `namespace_id` needs a lookup that
  private groups do not answer without a token.
