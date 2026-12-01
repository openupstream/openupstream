-- Up Migration

-- Metering of Functions (ARCHITECTURE.md, "Metering and billing"; decisions
-- 211 and 218): a Function's requests (`function_requests`) and the CPU
-- milliseconds they ran through (`function_cpu_ms`), from the runner's
-- counters, under the Function's own kind and id. Its response bytes are
-- `egress_gb`, as any routed Resource's.
alter table usage_events drop constraint usage_events_unit_check;
alter table usage_events add constraint usage_events_unit_check
    check (unit in ('cpu_seconds', 'cpu_hours', 'cpu_hours_1x', 'cpu_hours_2x', 'cpu_hours_4x', 'memory_gb_hours', 'storage_gb_hours',
                    'postgres_memory_gb_hours', 'postgres_storage_gb_hours', 'postgres_dev_memory_gb_hours', 'postgres_dev_storage_gb_hours',
                    'egress_gb', 'function_requests', 'function_cpu_ms'));
alter table usage_events drop constraint usage_events_resource_kind_check;
alter table usage_events add constraint usage_events_resource_kind_check
    check (resource_kind in ('database', 'postgres_server', 'bucket', 'service', 'job', 'function'));

-- Down Migration

alter table usage_events drop constraint usage_events_resource_kind_check;
alter table usage_events add constraint usage_events_resource_kind_check
    check (resource_kind in ('database', 'postgres_server', 'bucket', 'service', 'job')) not valid;
alter table usage_events drop constraint usage_events_unit_check;
alter table usage_events add constraint usage_events_unit_check
    check (unit in ('cpu_seconds', 'cpu_hours', 'cpu_hours_1x', 'cpu_hours_2x', 'cpu_hours_4x', 'memory_gb_hours', 'storage_gb_hours',
                    'postgres_memory_gb_hours', 'postgres_storage_gb_hours', 'postgres_dev_memory_gb_hours', 'postgres_dev_storage_gb_hours',
                    'egress_gb')) not valid;
