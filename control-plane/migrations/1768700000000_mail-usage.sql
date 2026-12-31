-- Up Migration

-- Metering of Mail (ARCHITECTURE.md, "Metering and billing"; decisions 244
-- and 270): the recipients a Message was accepted for (`mail_recipients`)
-- and its bytes times them (`egress_gb`), under the Mail domain it was sent
-- from. Kept beside whose Message it was, since deleting the Project
-- deletes the Message within the hour it is billed for.
alter table mail_message_accounts
    -- No foreign keys: both may be gone by then.
    add column project_id uuid,
    add column mail_domain_id uuid,
    add column recipients integer not null default 0 check (recipients >= 0),
    add column size_bytes integer not null default 0 check (size_bytes >= 0);
update mail_message_accounts a set project_id = m.project_id, mail_domain_id = d.id, size_bytes = m.size_bytes,
       recipients = (select count(*) from mail_deliveries r where r.message_id = m.id)
    from mail_messages m join mail_domains d on d.project_id = m.project_id
    where m.id = a.message_id and d.domain = lower(split_part(m.from_address, '@', 2));

alter table usage_events drop constraint usage_events_unit_check;
alter table usage_events add constraint usage_events_unit_check
    check (unit in ('cpu_seconds', 'cpu_hours', 'cpu_hours_1x', 'cpu_hours_2x', 'cpu_hours_4x', 'memory_gb_hours', 'storage_gb_hours',
                    'postgres_memory_gb_hours', 'postgres_storage_gb_hours', 'postgres_dev_memory_gb_hours', 'postgres_dev_storage_gb_hours',
                    'egress_gb', 'function_requests', 'function_cpu_ms', 'mail_recipients'));
alter table usage_events drop constraint usage_events_resource_kind_check;
alter table usage_events add constraint usage_events_resource_kind_check
    check (resource_kind in ('database', 'postgres_server', 'bucket', 'service', 'job', 'function', 'mail_domain'));

-- Down Migration

-- Usage events are append-only, so those of Mail stay; the old rules hold
-- for new rows only.
alter table usage_events drop constraint usage_events_resource_kind_check;
alter table usage_events add constraint usage_events_resource_kind_check
    check (resource_kind in ('database', 'postgres_server', 'bucket', 'service', 'job', 'function')) not valid;
alter table usage_events drop constraint usage_events_unit_check;
alter table usage_events add constraint usage_events_unit_check
    check (unit in ('cpu_seconds', 'cpu_hours', 'cpu_hours_1x', 'cpu_hours_2x', 'cpu_hours_4x', 'memory_gb_hours', 'storage_gb_hours',
                    'postgres_memory_gb_hours', 'postgres_storage_gb_hours', 'postgres_dev_memory_gb_hours', 'postgres_dev_storage_gb_hours',
                    'egress_gb', 'function_requests', 'function_cpu_ms')) not valid;
alter table mail_message_accounts
    drop column project_id, drop column mail_domain_id, drop column recipients, drop column size_bytes;
