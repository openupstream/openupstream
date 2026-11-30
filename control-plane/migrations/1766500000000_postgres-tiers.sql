-- Up Migration

-- A Postgres server is `production` (a primary and a standby, a PgBouncer
-- in each Site, continuous backups) or `development` (one instance and one
-- PgBouncer in its Home site, no backups), decision 201. Its memory and
-- storage are billed in units of their own per tier (decisions 200 and
-- 201); the `memory_gb_hours` and `storage_gb_hours` events of servers from
-- before stay (usage events are append-only).
alter table postgres_servers add column tier text not null default 'production' check (tier in ('production', 'development'));

alter table usage_events drop constraint usage_events_unit_check;
alter table usage_events add constraint usage_events_unit_check
    check (unit in ('cpu_seconds', 'cpu_hours', 'cpu_hours_1x', 'cpu_hours_2x', 'cpu_hours_4x', 'memory_gb_hours', 'storage_gb_hours',
                    'postgres_memory_gb_hours', 'postgres_storage_gb_hours', 'postgres_dev_memory_gb_hours', 'postgres_dev_storage_gb_hours',
                    'egress_gb'));

-- Down Migration

alter table usage_events drop constraint usage_events_unit_check;
alter table usage_events add constraint usage_events_unit_check
    check (unit in ('cpu_seconds', 'cpu_hours', 'cpu_hours_1x', 'cpu_hours_2x', 'cpu_hours_4x', 'memory_gb_hours', 'storage_gb_hours', 'egress_gb')) not valid;
alter table postgres_servers drop column tier;
