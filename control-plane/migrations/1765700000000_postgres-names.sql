-- Up Migration

-- The per-Database layout of a Postgres server (ARCHITECTURE.md, decision
-- 189, ADR-0015 section 3): each Database's database, owner and group
-- roles are named after its `postgres_name` (the name with `-` as `_` when
-- it was created, its source's in a restore, so a restore keeps the names
-- its roles and grants use). A server from before keeps its layout `app`:
-- the database and owner `app`, groups shared through Postgres's
-- predefined roles, and no second Database.
alter table databases add column postgres_name text check (postgres_name ~ '^[a-z][a-z0-9_]{0,50}$');

-- The default is `app`, what the release before creates, which knows no
-- layout during the rollout (decision 163); this release names
-- `databases` on every server it creates.
alter table postgres_servers add column layout text not null default 'app' check (layout in ('app', 'databases'));

-- A Database on a server with the per-Database layout has its names; one
-- on a server from before has none.
create function databases_postgres_name_fits_layout() returns trigger language plpgsql as $$
begin
    if (new.postgres_name is null) <> ((select layout from postgres_servers where id = new.server_id) = 'app') then
        raise exception 'Database % does not fit the layout of server %', new.id, new.server_id using errcode = 'check_violation';
    end if;
    return new;
end
$$;
-- Named to run after databases_moved_columns_on_insert, which sets server_id for the release before.
create trigger databases_z_postgres_name_fits_layout before insert or update of postgres_name, server_id on databases
    for each row execute function databases_postgres_name_fits_layout();

-- The release before inserts a Database without a server and without
-- names: its server, made by the trigger of the last migration, has the
-- layout `app`.
create or replace function databases_moved_columns_on_insert() returns trigger language plpgsql as $$
begin
    if new.server_id is null then
        insert into postgres_servers (id, project_id, name, home_site, memory_mb, storage_gb, auto_grow, max_storage_gb,
                                      restore_source_id, restore_target_time, restore_finished_at, created_at, deleted_at, objects_removed_at, layout)
        values (new.id, new.project_id, new.name, new.home_site, new.memory_mb, new.storage_gb, coalesce(new.auto_grow, true), new.max_storage_gb,
                new.restore_source_id, new.restore_target_time, new.restore_finished_at, coalesce(new.created_at, now()), new.deleted_at, new.objects_removed_at,
                'app');
        new.server_id := new.id;
    else
        select s.home_site, s.memory_mb, s.storage_gb, s.auto_grow, s.max_storage_gb, s.restore_target_time, s.restore_finished_at
        into new.home_site, new.memory_mb, new.storage_gb, new.auto_grow, new.max_storage_gb, new.restore_target_time, new.restore_finished_at
        from postgres_servers s where s.id = new.server_id;
    end if;
    return new;
end
$$;

-- Down Migration

create or replace function databases_moved_columns_on_insert() returns trigger language plpgsql as $$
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
drop trigger "databases_z_postgres_name_fits_layout" on databases;
drop function databases_postgres_name_fits_layout();
alter table postgres_servers drop column layout;
alter table databases drop column postgres_name;
