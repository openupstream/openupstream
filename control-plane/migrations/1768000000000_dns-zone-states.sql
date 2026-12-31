-- Up Migration

-- What the DNS operator made of the zones and records at the DNS provider,
-- as it reports it (ARCHITECTURE.md, decisions 246 and 256): `waiting`
-- until it has applied them, `refused` with the provider's reason. A
-- record's version goes up with each change, so a report about what it was
-- before says nothing about what it is now.
alter table dns_zones
    add column state text not null default 'waiting' check (state in ('waiting', 'published', 'refused')),
    add column state_reason text,
    -- The parent zone's NS records for the domain, as last asked of public DNS; null: not asked yet.
    add column delegated_to text[],
    add column delegation_checked_at timestamptz;

alter table dns_records
    add column version integer not null default 1,
    add column state text not null default 'waiting' check (state in ('waiting', 'applied', 'refused')),
    add column state_reason text;

-- Domains whose zone is to be deleted at the provider: only what is listed
-- here is, never a zone just because no row has it. A database restored to
-- an earlier state must not take a customer's domain down. A row goes once
-- the operator reports the zone gone, or when the domain is verified again.
create table dns_zone_removals (
    id uuid primary key default gen_random_uuid(),
    domain text not null unique,
    created_at timestamptz not null default now()
);

create trigger dns_zones_notify after insert or update or delete on dns_zones for each statement execute function notify_operator_rows();
create trigger dns_records_notify after insert or update or delete on dns_records for each statement execute function notify_operator_rows();
create trigger dns_zone_removals_notify after insert or update or delete on dns_zone_removals for each statement execute function notify_operator_rows();

-- Down Migration

drop table dns_zone_removals;
drop trigger dns_records_notify on dns_records;
drop trigger dns_zones_notify on dns_zones;
alter table dns_records drop column version, drop column state, drop column state_reason;
alter table dns_zones drop column state, drop column state_reason, drop column delegated_to, drop column delegation_checked_at;
