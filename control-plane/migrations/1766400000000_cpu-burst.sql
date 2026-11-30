-- Up Migration

-- Each Service and Job chooses how far it may use idle CPU beyond its
-- configured CPU (decision 198): 1 (never), 2 (the default, as since
-- decision 192) or 4 times it. Each choice is billed as a unit of its own:
-- `cpu_hours_1x`, `cpu_hours_2x` and `cpu_hours_4x`. Usage events are
-- append-only, so the `cpu_hours` events from before stay; each was of a
-- pod that burst 2×.
alter table services add column cpu_burst smallint not null default 2 check (cpu_burst in (1, 2, 4));
alter table jobs add column cpu_burst smallint not null default 2 check (cpu_burst in (1, 2, 4));

alter table usage_events drop constraint usage_events_unit_check;
alter table usage_events add constraint usage_events_unit_check
    check (unit in ('cpu_seconds', 'cpu_hours', 'cpu_hours_1x', 'cpu_hours_2x', 'cpu_hours_4x', 'memory_gb_hours', 'storage_gb_hours', 'egress_gb'));

-- Down Migration

alter table usage_events drop constraint usage_events_unit_check;
alter table usage_events add constraint usage_events_unit_check
    check (unit in ('cpu_seconds', 'cpu_hours', 'memory_gb_hours', 'storage_gb_hours', 'egress_gb')) not valid;
alter table jobs drop column cpu_burst;
alter table services drop column cpu_burst;
