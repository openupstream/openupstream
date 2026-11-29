-- Up Migration

-- CPU is billed as configured, not as measured (decision 195): Services and
-- Jobs get `cpu_hours`, the CPU their pods request times the hours they
-- run; a Database's CPU follows its memory (decision 151) and is in the
-- price of its memory. `cpu_seconds` stays for the events from before.
alter table usage_events drop constraint usage_events_unit_check;
alter table usage_events add constraint usage_events_unit_check
    check (unit in ('cpu_seconds', 'cpu_hours', 'memory_gb_hours', 'storage_gb_hours', 'egress_gb'));

-- Down Migration

alter table usage_events drop constraint usage_events_unit_check;
alter table usage_events add constraint usage_events_unit_check
    check (unit in ('cpu_seconds', 'memory_gb_hours', 'storage_gb_hours', 'egress_gb')) not valid;
