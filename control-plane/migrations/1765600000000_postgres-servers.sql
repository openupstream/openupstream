-- Up Migration

-- Postgres servers (ARCHITECTURE.md, decision 189, ADR-0015): the running
-- Postgres of a Project, which holds its Databases and is what is sized,
-- placed, grown, restored and has its Kubernetes objects removed. Every
-- existing Database gets a server of its own with the Database's id and
-- name, so the Cluster, its Secrets and the backup folder keep their names
-- (`db-<id>`).
--
-- Expand only (decision 163): the columns that move stay on `databases`
-- for one release, kept equal to the server's by triggers in both
-- directions, so the release before, which reads and writes them there,
-- keeps working during the rollout. The release after drops them with the
-- triggers.
create table postgres_servers (
    id uuid primary key default gen_random_uuid(),
    project_id uuid not null references projects (id) on delete cascade,
    name text not null check (name ~ '^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'),
    home_site text not null check (home_site ~ '^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$'),
    memory_mb integer not null check (memory_mb >= 256),
    storage_gb integer not null check (storage_gb > 0),
    auto_grow boolean not null default true,
    max_storage_gb integer,
    restore_source_id uuid,
    restore_target_time timestamptz,
    restore_finished_at timestamptz,
    created_at timestamptz not null default now(),
    deleted_at timestamptz,
    objects_removed_at timestamptz check (objects_removed_at is null or deleted_at is not null),
    constraint postgres_servers_max_storage_gb check (max_storage_gb is null or max_storage_gb >= storage_gb),
    constraint postgres_servers_restore_finished_needs_source check (restore_finished_at is null or restore_source_id is not null),
    constraint postgres_servers_restore_target_needs_source check (restore_target_time is null or restore_source_id is not null),
    constraint postgres_servers_restore_not_self check (restore_source_id is distinct from id)
);
create unique index postgres_servers_project_id_name_key on postgres_servers (project_id, name) where deleted_at is null;
create index postgres_servers_deleted_at on postgres_servers (deleted_at) where deleted_at is not null;

insert into postgres_servers (id, project_id, name, home_site, memory_mb, storage_gb, auto_grow, max_storage_gb,
                              restore_source_id, restore_target_time, restore_finished_at, created_at, deleted_at, objects_removed_at)
select id, project_id, name, home_site, memory_mb, storage_gb, auto_grow, max_storage_gb,
       restore_source_id, restore_target_time, restore_finished_at, created_at, deleted_at, objects_removed_at
from databases;

alter table databases add column server_id uuid references postgres_servers (id) on delete cascade;
update databases set server_id = id;
alter table databases alter column server_id set not null;
create index databases_server_id on databases (server_id);

create function postgres_servers_project_alive() returns trigger language plpgsql as $$
begin
    if new.deleted_at is null and exists (select 1 from projects where id = new.project_id and deleted_at is not null) then
        raise exception 'project % is deleted', new.project_id using errcode = 'foreign_key_violation';
    end if;
    return new;
end
$$;
create trigger postgres_servers_project_alive before insert or update of deleted_at, project_id on postgres_servers
    for each row execute function postgres_servers_project_alive();
create trigger postgres_servers_account_not_held before insert on postgres_servers
    for each row execute function resource_account_not_held();
create trigger postgres_servers_notify after insert or update or delete on postgres_servers
    for each row execute function notify_operator_rows();

-- A Database's server is in its own Project.
create function databases_server_in_project() returns trigger language plpgsql as $$
begin
    if not exists (select 1 from postgres_servers where id = new.server_id and project_id = new.project_id) then
        raise exception 'server % is not in project %', new.server_id, new.project_id using errcode = 'foreign_key_violation';
    end if;
    return new;
end
$$;

-- Until the contract release: an insert without a server (the release
-- before) creates one from the row, as the migration did; an insert with
-- one (this release) takes the moved columns from it.
create function databases_moved_columns_on_insert() returns trigger language plpgsql as $$
begin
    if new.server_id is null then
        insert into postgres_servers (id, project_id, name, home_site, memory_mb, storage_gb, auto_grow, max_storage_gb,
                                      restore_source_id, restore_target_time, restore_finished_at, created_at, deleted_at, objects_removed_at)
        values (new.id, new.project_id, new.name, new.home_site, new.memory_mb, new.storage_gb, coalesce(new.auto_grow, true), new.max_storage_gb,
                new.restore_source_id, new.restore_target_time, new.restore_finished_at, coalesce(new.created_at, now()), new.deleted_at, new.objects_removed_at);
        new.server_id := new.id;
    else
        select s.home_site, s.memory_mb, s.storage_gb, s.auto_grow, s.max_storage_gb, s.restore_target_time, s.restore_finished_at
        into new.home_site, new.memory_mb, new.storage_gb, new.auto_grow, new.max_storage_gb, new.restore_target_time, new.restore_finished_at
        from postgres_servers s where s.id = new.server_id;
    end if;
    return new;
end
$$;
create trigger databases_moved_columns_on_insert before insert on databases
    for each row execute function databases_moved_columns_on_insert();
create trigger databases_server_in_project before insert or update of server_id, project_id on databases
    for each row execute function databases_server_in_project();

-- The release before writes sizes, auto-grow, the restore's end, the
-- delete and the removal of objects on the Database: they go to its server,
-- the delete (and its time) once no other live Database is on it.
create function databases_moved_columns_to_server() returns trigger language plpgsql as $$
declare
    alone boolean := not exists (select 1 from databases where server_id = new.server_id and id <> new.id and deleted_at is null);
begin
    if pg_trigger_depth() > 1 then
        return null;
    end if;
    update postgres_servers set home_site = new.home_site, memory_mb = new.memory_mb, storage_gb = new.storage_gb,
           auto_grow = new.auto_grow, max_storage_gb = new.max_storage_gb, restore_finished_at = new.restore_finished_at,
           deleted_at = case when alone and new.deleted_at is distinct from old.deleted_at then new.deleted_at else deleted_at end,
           objects_removed_at = case when alone then new.objects_removed_at else objects_removed_at end
    where id = new.server_id
      and ((old.home_site, old.memory_mb, old.storage_gb, old.auto_grow, old.max_storage_gb, old.restore_finished_at, old.deleted_at, old.objects_removed_at)
           is distinct from
           (new.home_site, new.memory_mb, new.storage_gb, new.auto_grow, new.max_storage_gb, new.restore_finished_at, new.deleted_at, new.objects_removed_at));
    return null;
end
$$;
create trigger databases_moved_columns_to_server after update on databases
    for each row execute function databases_moved_columns_to_server();

-- The release before purges a Database by deleting its row: its server
-- goes with it once no Database is left on it.
create function databases_delete_server() returns trigger language plpgsql as $$
begin
    if pg_trigger_depth() > 1 then
        return null;
    end if;
    delete from postgres_servers s where s.id = old.server_id and not exists (select 1 from databases where server_id = old.server_id);
    return null;
end
$$;
create trigger databases_delete_server after delete on databases
    for each row execute function databases_delete_server();

-- This release writes them on the server: its Databases get them too.
create function postgres_servers_moved_columns_to_databases() returns trigger language plpgsql as $$
begin
    if pg_trigger_depth() > 1 then
        return null;
    end if;
    update databases set home_site = new.home_site, memory_mb = new.memory_mb, storage_gb = new.storage_gb,
           auto_grow = new.auto_grow, max_storage_gb = new.max_storage_gb, restore_finished_at = new.restore_finished_at,
           objects_removed_at = coalesce(objects_removed_at, case when deleted_at is not null then new.objects_removed_at end)
    where server_id = new.id;
    return null;
end
$$;
create trigger postgres_servers_moved_columns_to_databases after update on postgres_servers
    for each row execute function postgres_servers_moved_columns_to_databases();

-- Down Migration

drop trigger if exists postgres_servers_moved_columns_to_databases on postgres_servers;
drop function if exists postgres_servers_moved_columns_to_databases();
drop trigger if exists databases_delete_server on databases;
drop function if exists databases_delete_server();
drop trigger if exists databases_moved_columns_to_server on databases;
drop function if exists databases_moved_columns_to_server();
drop trigger if exists databases_server_in_project on databases;
drop trigger if exists databases_moved_columns_on_insert on databases;
drop function if exists databases_moved_columns_on_insert();
drop function if exists databases_server_in_project();
alter table databases drop column server_id;
drop table postgres_servers;
drop function if exists postgres_servers_project_alive();
