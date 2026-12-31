-- Up Migration

-- DNS hosting (ARCHITECTURE.md, decisions 246 and 254; ADR-0026): the
-- zones and records the Accounts want. An operator will make the DNS
-- provider match them.
--
-- A zone is pending until the Account has proven that the domain is its
-- own; pending ones reserve nothing, so nobody can squat a domain, and one
-- verified zone per domain exists. The token is the TXT record's value and
-- a label of the zone's own nameserver names, so it is lowercase. That no
-- verified zone lies below another cannot be said as a constraint; the
-- control plane checks it under an advisory lock (src/dns/store.ts).
create table dns_zones (
    id uuid primary key default gen_random_uuid(),
    -- Not deleted with the Project: a Project with DNS zones is not deleted.
    project_id uuid not null references projects (id),
    domain text not null check (
        length(domain) <= 253
        and domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'
    ),
    token text not null unique check (token ~ '^[0-9a-f]{32}$'),
    verified_at timestamptz,
    verified_by text check (verified_by in ('txt', 'delegation')),
    created_at timestamptz not null default now(),
    unique (project_id, domain),
    check ((verified_at is null) = (verified_by is null))
);

create unique index dns_zones_verified_domain_key on dns_zones (domain) where verified_at is not null;

create trigger dns_zones_account_not_held before insert on dns_zones
    for each row execute function resource_account_not_held();

-- Names are relative to the domain, `@` for the domain itself; values are
-- in the one form src/dns/records.ts writes, so no record is there twice.
create table dns_records (
    id uuid primary key default gen_random_uuid(),
    zone_id uuid not null references dns_zones (id) on delete cascade,
    name text not null check (length(name) between 1 and 253 and name = lower(name)),
    type text not null check (type in ('A', 'AAAA', 'CNAME', 'MX', 'TXT', 'CAA', 'SRV', 'NS')),
    ttl integer not null check (ttl between 60 and 604800),
    value text not null check (length(value) between 1 and 2048),
    created_at timestamptz not null default now()
);

-- By a hash: a long TXT value does not fit an index entry.
create unique index dns_records_once_key on dns_records (zone_id, name, type, md5(value));

-- How many zones an Account may have, raised by the installation's admins;
-- null: the installation's setting (DNS_ZONES_PER_ACCOUNT).
alter table accounts add column dns_zone_limit integer check (dns_zone_limit between 0 and 10000);

-- Down Migration

alter table accounts drop column dns_zone_limit;
drop table dns_records;
drop table dns_zones;
