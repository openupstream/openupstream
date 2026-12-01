-- Up Migration

-- Functions (ARCHITECTURE.md, "Functions"; decisions 159 and 216;
-- docs/adr/0010-functions.md): a WebAssembly component of the Project
-- that answers the requests of a Route itself.
--
-- A component is kept here, per Project, by the SHA-256 of its bytes
-- (decision 216): the Function's row and the component it names are
-- written in one transaction, and both are backed up with the control
-- plane's Database. Uploading the same bytes again finds the same row. The
-- cleanup deletes a component no Function names once it is a day old.
create table function_components (
    project_id uuid not null references projects (id) on delete cascade,
    digest text not null check (digest ~ '^sha256:[0-9a-f]{64}$'),
    bytes bytea not null,
    size_bytes integer not null check (size_bytes between 1 and 33554432 and size_bytes = octet_length(bytes)),
    created_at timestamptz not null default now(),
    primary key (project_id, digest)
);

-- The limits are the runner's (function-runner/src/config.rs), whose file
-- refuses a Function out of range. `secret_names`, `variables` and
-- `env_version` are what a Service's definition has (decision 170).
create table functions (
    id uuid primary key default gen_random_uuid(),
    project_id uuid not null references projects (id) on delete cascade,
    name text not null check (name ~ '^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'),
    component_digest text not null,
    memory_mb integer not null default 64 check (memory_mb between 1 and 512),
    cpu_ms integer not null default 50 check (cpu_ms between 1 and 60000),
    timeout_ms integer not null default 30000 check (timeout_ms between 1 and 60000),
    secret_names text[] not null default '{}',
    variables jsonb not null default '{}',
    env_version text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (project_id, name),
    unique (id, project_id),
    foreign key (project_id, component_digest) references function_components (project_id, digest)
);

create index functions_component_idx on functions (project_id, component_digest);

-- The Buckets and Services of its Project a Function reaches by name
-- (`http://<name>/`). project_id pins them to the Function's Project, as
-- for Routes. A Bucket or Service named here is not deleted: the keys are
-- checked at commit, so deleting the whole Project, which removes the
-- Function in the same statement, is not refused.
create table function_origins (
    function_id uuid not null,
    project_id uuid not null,
    name text not null check (name ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),
    bucket_id uuid,
    service_id uuid,
    primary key (function_id, name),
    foreign key (function_id, project_id) references functions (id, project_id) on delete cascade,
    foreign key (bucket_id, project_id) references buckets (id, project_id) deferrable initially deferred,
    foreign key (service_id, project_id) references services (id, project_id) deferrable initially deferred,
    check (num_nonnulls(bucket_id, service_id) = 1)
);

create index function_origins_bucket_id_idx on function_origins (bucket_id) where bucket_id is not null;
create index function_origins_service_id_idx on function_origins (service_id) where service_id is not null;

-- A Route may target a Function, as a Bucket or a Service.
alter table routes add column function_id uuid;
alter table routes add constraint routes_function_id_fkey
    foreign key (function_id, project_id) references functions (id, project_id) deferrable initially deferred;
alter table routes drop constraint routes_check;
alter table routes add constraint routes_check check (num_nonnulls(bucket_id, service_id, function_id) = 1);
create index routes_function_id_idx on routes (function_id) where function_id is not null;

-- As for the other Resources: a deleted Project holds no new ones, and an
-- Account with a Hold creates none (a component is no use to it either).
create trigger functions_project_alive before insert or update of project_id on functions
    for each row execute function services_project_alive();
create trigger functions_account_not_held before insert on functions
    for each row execute function resource_account_not_held();
create trigger function_components_project_alive before insert on function_components
    for each row execute function services_project_alive();
create trigger function_components_account_not_held before insert on function_components
    for each row execute function resource_account_not_held();

-- A Service a Function names as an origin keeps its port, as a routed one
-- does (1762100000000_service-port-optional.sql).
create function services_origin_keep_port() returns trigger language plpgsql as $$
begin
    if new.port is null and exists (select 1 from function_origins where service_id = new.id) then
        raise exception 'a Function names service % as an origin', new.id using errcode = 'OUORG';
    end if;
    return new;
end
$$;

create trigger services_origin_keep_port before update of port on services
    for each row execute function services_origin_keep_port();

-- Wakes the Functions operator's long-poll (decision 178).
create trigger functions_notify after insert or update or delete on functions for each row execute function notify_operator_rows();
create trigger function_origins_notify after insert or update or delete on function_origins for each row execute function notify_operator_rows();

-- Down Migration

drop trigger function_origins_notify on function_origins;
drop trigger functions_notify on functions;
drop trigger services_origin_keep_port on services;
drop function services_origin_keep_port();
-- Fails while a Route targets a Function: delete those Routes first.
alter table routes drop constraint routes_check;
alter table routes add constraint routes_check check (num_nonnulls(bucket_id, service_id) = 1);
drop index routes_function_id_idx;
alter table routes drop constraint routes_function_id_fkey;
alter table routes drop column function_id;
drop table function_origins;
drop table functions;
drop table function_components;
