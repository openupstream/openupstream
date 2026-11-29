-- Up Migration

-- Contract (decision 163) of the Postgres servers migration
-- (1765600000000, decision 189): no running release reads or writes a
-- Database's sizes, Home site, growth, restore end or object removal on
-- `databases` any more; they are its server's. The triggers that kept
-- both tables equal for the release before go with the columns. A
-- Database's own restore source (`restore_source_id`) stays.
drop trigger postgres_servers_moved_columns_to_databases on postgres_servers;
drop function postgres_servers_moved_columns_to_databases();
drop trigger databases_delete_server on databases;
drop function databases_delete_server();
drop trigger databases_moved_columns_to_server on databases;
drop function databases_moved_columns_to_server();
drop trigger databases_moved_columns_on_insert on databases;
drop function databases_moved_columns_on_insert();

alter table databases
    drop column home_site,
    drop column memory_mb,
    drop column storage_gb,
    drop column auto_grow,
    drop column max_storage_gb,
    drop column restore_target_time,
    drop column restore_finished_at,
    drop column objects_removed_at;

-- Down Migration

-- The columns come back filled from the servers, without the triggers
-- that kept them equal: enough to revert the migrations before.
alter table databases
    add column home_site text,
    add column memory_mb integer,
    add column storage_gb integer,
    add column auto_grow boolean,
    add column max_storage_gb integer,
    add column restore_target_time timestamptz,
    add column restore_finished_at timestamptz,
    add column objects_removed_at timestamptz;
update databases d set home_site = s.home_site, memory_mb = s.memory_mb, storage_gb = s.storage_gb, auto_grow = s.auto_grow,
       max_storage_gb = s.max_storage_gb, restore_target_time = s.restore_target_time, restore_finished_at = s.restore_finished_at,
       objects_removed_at = case when d.deleted_at is not null then s.objects_removed_at end
from postgres_servers s where s.id = d.server_id;
alter table databases
    alter column home_site set not null,
    alter column memory_mb set not null,
    alter column storage_gb set not null,
    alter column auto_grow set not null,
    alter column auto_grow set default true,
    add constraint databases_home_site_check check (home_site ~ '^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$'),
    add constraint databases_memory_mb_check check (memory_mb >= 256),
    add constraint databases_storage_gb_check check (storage_gb > 0),
    add constraint databases_max_storage_gb check (max_storage_gb is null or max_storage_gb >= storage_gb),
    add constraint databases_restore_finished_needs_source check (restore_finished_at is null or restore_source_id is not null),
    add constraint databases_restore_target_needs_source check (restore_target_time is null or restore_source_id is not null),
    add constraint databases_objects_removed_at_check check (objects_removed_at is null or deleted_at is not null);
