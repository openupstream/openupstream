-- Up Migration

-- The Kubernetes Secret `project-secrets`, which held all of a Project's
-- values for every pod, is no longer written (ARCHITECTURE.md, decision
-- 170): each Service and Job reads a Secret of its own. The one each
-- Project has is queued for the secrets pass to delete, and the version of
-- it that Services rolled on goes.
insert into env_secret_removals (project_id, name)
select id, 'project-secrets' from projects where deleted_at is null
on conflict do nothing;

alter table projects drop column secrets_version;

-- Down Migration

alter table projects add column secrets_version text;
