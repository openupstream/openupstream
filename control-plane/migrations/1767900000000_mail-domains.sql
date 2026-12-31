-- Up Migration

-- Mail domains (ARCHITECTURE.md, "Mail", decisions 241, 253 and 255;
-- ADR-0025): the domains a Project sends e-mail from.
--
-- A Mail domain is pending until its two DKIM CNAMEs are found. They name
-- its own id, so DNS says which claim of a domain is the owner's: pending
-- claims reserve nothing, and a claim that is verified takes the domain
-- from the one verified before it (control-plane/src/mail/store.ts).
create table mail_domains (
    id uuid primary key default gen_random_uuid(),
    project_id uuid not null references projects (id) on delete cascade,
    -- 237: `oup1._domainkey.` before it still is a name of 253 characters.
    domain text not null check (
        length(domain) <= 237
        and domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'
    ),
    -- The label of the optional bounce subdomain.
    bounce_label text not null default 'bounce' check (bounce_label ~ '^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'),
    verified_at timestamptz,
    -- Since when a verified one's DKIM records are not found; it stays verified for a grace period.
    failing_since timestamptz,
    -- When it stopped being verified, if it ever was.
    lost_at timestamptz,
    -- What the last check found per record; null before the first.
    dkim1_state text check (dkim1_state in ('found', 'missing', 'different')),
    dkim2_state text check (dkim2_state in ('found', 'missing', 'different')),
    bounce_state text check (bounce_state in ('found', 'missing', 'different')),
    dmarc_state text check (dmarc_state in ('found', 'missing')),
    checked_at timestamptz,
    next_check_at timestamptz not null default now(),
    created_at timestamptz not null default now(),
    unique (project_id, domain),
    check (length(bounce_label) + 1 + length(domain) <= 253),
    check (failing_since is null or verified_at is not null)
);

create unique index mail_domains_verified_domain_key on mail_domains (domain) where verified_at is not null;
create index mail_domains_next_check on mail_domains (next_check_at);

-- As for every Resource, none for an Account with a Hold (account-holds).
create trigger mail_domains_account_not_held before insert on mail_domains
    for each row execute function resource_account_not_held();

-- The platform's DKIM keys (decision 253), shared by all Mail domains: one
-- per selector, the private half sealed with the key-encryption key. One of
-- them signs; the other is there for the next rotation.
create table mail_dkim_keys (
    selector text primary key check (selector in ('oup1', 'oup2')),
    kek_id text not null,
    private_key bytea not null,
    -- Base64 of the SubjectPublicKeyInfo, as a DKIM record's p= has it.
    public_key text not null,
    signing boolean not null,
    created_at timestamptz not null default now()
);

create unique index mail_dkim_keys_one_signing on mail_dkim_keys (signing) where signing;

-- Down Migration

drop table mail_dkim_keys;
drop trigger mail_domains_account_not_held on mail_domains;
drop table mail_domains;
