-- Up Migration

-- A container gets the Secrets and Variables its definition names
-- (ARCHITECTURE.md, decision 170;
-- docs/adr/0013-a-container-gets-what-its-definition-names.md).
-- `secret_names`: the Project's Secrets a Service or Job reads, each an
-- environment variable of that name. `variables`: its plain settings.
-- `env_version`: the version of its named Secrets that the control plane
-- has written into its Kubernetes Secret, which rolls a Service when it
-- changes.
alter table services
    add column secret_names text[] not null default '{}',
    add column variables jsonb not null default '{}',
    add column env_version text;
alter table jobs
    add column secret_names text[] not null default '{}',
    add column variables jsonb not null default '{}',
    add column env_version text;

-- Until now every Service and Job got every Secret of its Project. Each
-- existing one names them all, so its containers' environment stays as it
-- was; its owner narrows the list afterwards. No limit and no name rule is
-- applied here: a list the API would refuse keeps working and can only be
-- changed to one that follows the rules.
update services s set secret_names = coalesce((select array_agg(name order by name) from secrets where project_id = s.project_id), '{}');
update jobs j set secret_names = coalesce((select array_agg(name order by name) from secrets where project_id = j.project_id), '{}');

-- The version as src/environment/version.ts computes it, so the secrets
-- pass finds it current and a Service rolls once with the update (to read
-- its own Kubernetes Secret), not a second time when the version is first
-- recorded.
update services s set env_version = md5(array_to_string(s.secret_names, ',') || '|' || coalesce(
    (select string_agg(x.name || '@' || extract(epoch from x.updated_at)::text, ',' order by x.name)
     from secrets x where x.project_id = s.project_id and x.name = any (s.secret_names)), ''));
update jobs j set env_version = md5(array_to_string(j.secret_names, ',') || '|' || coalesce(
    (select string_agg(x.name || '@' || extract(epoch from x.updated_at)::text, ',' order by x.name)
     from secrets x where x.project_id = j.project_id and x.name = any (j.secret_names)), ''));

-- Kubernetes Secrets of deleted Services and Jobs, and of ones that stopped
-- naming any Secret, still to be removed from their Project's namespace:
-- the secrets pass deletes each and then its row, so a failed delete is
-- tried again and no value stays behind for something that no longer
-- reads it.
create table env_secret_removals (
    project_id uuid not null references projects (id) on delete cascade,
    name text not null,
    created_at timestamptz not null default now(),
    primary key (project_id, name)
);

-- Down Migration

drop table env_secret_removals;
alter table jobs drop column env_version, drop column variables, drop column secret_names;
alter table services drop column env_version, drop column variables, drop column secret_names;
