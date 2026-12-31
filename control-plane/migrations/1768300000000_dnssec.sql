-- Up Migration

-- DNSSEC of a DNS zone (ARCHITECTURE.md, decision 260; ADR-0026). `signing`
-- is what the Account asked for: null for nothing, and then a zone that is
-- signed at the DNS provider all the same stays so and becomes `on`; `off`
-- only until the operator has done it.
alter table dns_zones
    add column signing text check (signing in ('on', 'off')),
    -- The public key the provider signs with, `flags protocol algorithm key`; null: not signed.
    add column dnskey text,
    -- The parent zone's DS records for the domain, as last asked of public DNS; null: not asked yet.
    add column parent_ds text[],
    add column parent_ds_checked_at timestamptz,
    -- The TTL of ours there, and until when resolvers may keep it once it is gone.
    add column parent_ds_ttl integer,
    add column ds_cached_until timestamptz,
    -- Since when the domain is delegated to our nameservers alone.
    add column delegated_since timestamptz;

-- Down Migration

alter table dns_zones
    drop column signing, drop column dnskey, drop column parent_ds, drop column parent_ds_checked_at,
    drop column parent_ds_ttl, drop column ds_cached_until, drop column delegated_since;
