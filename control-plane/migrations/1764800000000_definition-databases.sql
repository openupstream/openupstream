-- Up Migration

-- A container reaches the Databases its definition names, with a role of
-- its own (ARCHITECTURE.md, decision 173;
-- docs/adr/0014-a-container-reaches-the-databases-its-definition-names.md).
--
-- `databases`: the Databases a Service or Job names, in its order, as
-- `[{"id": <Database id>, "access": "own" | "owner"}]`. The first one's
-- URL is also `DATABASE_URL`.
alter table services add column databases jsonb not null default '[]';
alter table jobs add column databases jsonb not null default '[]';

-- Until now every Service and Job got every Database of its Project as its
-- owner. Each existing one names them all that way, oldest first, so its
-- containers' environment stays as it was.
update services s set databases = coalesce(
    (select jsonb_agg(jsonb_build_object('id', d.id, 'access', 'owner') order by d.created_at, d.id)
     from databases d where d.project_id = s.project_id and d.deleted_at is null), '[]');
update jobs j set databases = coalesce(
    (select jsonb_agg(jsonb_build_object('id', d.id, 'access', 'owner') order by d.created_at, d.id)
     from databases d where d.project_id = j.project_id and d.deleted_at is null), '[]');

-- Whether a Database has the group roles a role of a Service or Job is a
-- member of (`oup_connect`), which only the SQL at its creation can make.
-- The ones from before have not, and can be named with `owner` only.
alter table databases add column group_roles boolean not null default false;
alter table databases alter column group_roles set default true;

-- The Postgres role of one Service or Job in one Database: `svc_<name>` or
-- `job_<name>`, with a password of its own, sealed with the Project's data
-- key. It lives as long as its Service or Job: `active` while the
-- definition names the Database, and without a login otherwise. A deleted
-- definition leaves the row without an owner until the role is cleaned up.
create table definition_roles (
    id uuid primary key,
    database_id uuid not null references databases (id) on delete cascade,
    service_id uuid references services (id) on delete set null,
    job_id uuid references jobs (id) on delete set null,
    name text not null check (name ~ '^(svc|job)_[a-z0-9_]{1,59}$'),
    password bytea not null,
    active boolean not null default true,
    created_at timestamptz not null default now(),
    check (service_id is null or job_id is null),
    unique (database_id, name)
);

create index definition_roles_service on definition_roles (service_id) where service_id is not null;
create index definition_roles_job on definition_roles (job_id) where job_id is not null;

-- Down Migration

drop table definition_roles;
alter table databases drop column group_roles;
alter table jobs drop column databases;
alter table services drop column databases;
