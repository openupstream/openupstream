-- Up Migration

-- Invitations into an Account (ARCHITECTURE.md, decision 142;
-- docs/adr/0006-invitations-roles-account-tokens.md). An owner invites an
-- address with a role, or with grants on Databases of the Account
-- (`invitation_grants`); someone signed in with that address accepts it
-- and becomes a Member. Only the token's SHA-256 is kept. An address has
-- at most one pending invitation per Account. Accepted, declined, revoked
-- and expired ones are deleted 30 days later by the cleanup.
create table invitations (
    id uuid primary key default gen_random_uuid(),
    account_id uuid not null references accounts (id) on delete cascade,
    email text not null check (position('@' in email) > 1),
    role text check (role in ('owner', 'developer')),
    -- The inviting owner's address, as the e-mail named it.
    invited_by text not null,
    token_hash bytea not null unique check (length(token_hash) = 32),
    state text not null default 'pending' check (state in ('pending', 'accepted', 'declined', 'revoked')),
    created_at timestamptz not null default now(),
    expires_at timestamptz not null,
    ended_at timestamptz,
    check ((state = 'pending') = (ended_at is null))
);
create unique index invitations_pending on invitations (account_id, lower(email)) where state = 'pending';

create table invitation_grants (
    invitation_id uuid not null references invitations (id) on delete cascade,
    database_id uuid not null references databases (id) on delete cascade,
    access text not null check (access in ('read', 'write', 'owner')),
    primary key (invitation_id, database_id)
);

-- Every invitation e-mail sent, for the limits: 20 a day per Account, one
-- an hour per address. Deleted by the cleanup after a day.
create table invitation_mails (
    account_id uuid not null references accounts (id) on delete cascade,
    email text not null,
    sent_at timestamptz not null default now()
);
create index invitation_mails_account on invitation_mails (account_id, sent_at);
create index invitation_mails_email on invitation_mails (lower(email), sent_at);

-- Down Migration

drop table invitation_mails;
drop table invitation_grants;
drop table invitations;
