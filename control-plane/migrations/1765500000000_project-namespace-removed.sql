-- Up Migration

-- When the cleanup removed a deleted Project's namespace (ARCHITECTURE.md,
-- decision 188): soon after the delete, while its Database rows wait for
-- their backups' retention to pass. Nothing in the namespace is needed for
-- that wait, and a restore can only target a live Project. Null while the
-- namespace may still be there.
alter table projects add column namespace_removed_at timestamptz check (namespace_removed_at is null or deleted_at is not null);

-- Down Migration

alter table projects drop column namespace_removed_at;
