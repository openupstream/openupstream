-- Up Migration

-- Trust rules for CI (ARCHITECTURE.md, decision 234; ADR-0024): an
-- Account token may have, instead of a secret and an expiry, the CI runs
-- it trusts. Such a run exchanges its OIDC ID token for a secret valid 15
-- minutes, kept in account_token_secrets like any other. A token is one
-- kind or the other: no expiry exactly when it has trust rules (checked by
-- the API, which writes both together).
alter table account_tokens alter column expires_at drop not null;

-- One rule per CI run shape: the issuer, the repository (`owner/repo` on
-- GitHub, the project's path on GitLab.com, lowercase), the branch and the
-- environment when the rule names them, and on GitHub the owner's numeric
-- id, looked up when the rule was made.
create table account_token_trust_rules (
    account_token_id uuid not null references account_tokens (id) on delete cascade,
    position smallint not null check (position between 0 and 9),
    issuer text not null check (issuer in ('github', 'gitlab')),
    repository text not null check (repository = lower(repository) and length(repository) between 3 and 255),
    branch text check (length(branch) between 1 and 255),
    environment text check (length(environment) between 1 and 255),
    owner_id text check ((issuer = 'github') = (owner_id is not null)),
    primary key (account_token_id, position)
);

-- Down Migration

drop table account_token_trust_rules;
-- Tokens for CI end, as if revoked, rather than go: their Postgres roles
-- keep pointing at them while the Databases operator drops them.
delete from account_token_secrets s using account_tokens t where s.account_token_id = t.id and t.expires_at is null;
update database_roles r set dropped_at = now() from account_tokens t where r.account_token_id = t.id and t.expires_at is null and r.dropped_at is null;
update account_tokens set expires_at = now(), revoked_at = coalesce(revoked_at, now()) where expires_at is null;
alter table account_tokens alter column expires_at set not null;
