-- Up Migration

-- The Kubernetes Secret `project-secrets`, which held all of a Project's
-- values for every pod, is no longer written (ARCHITECTURE.md, decision
-- 170): each Service and Job reads a Secret of its own. The one each
-- Project has is queued for the secrets pass to delete, and the version of
-- it that Services rolled on goes.
-- Only where one was written: a Project with a data key, a Service or a
-- Job. One that never had any has no namespace, and its row would never go.
insert into env_secret_removals (project_id, name)
select p.id, 'project-secrets' from projects p
where p.deleted_at is null
  and (exists (select 1 from project_data_keys k where k.project_id = p.id)
       or exists (select 1 from services s where s.project_id = p.id)
       or exists (select 1 from jobs j where j.project_id = p.id))
on conflict do nothing;

alter table projects drop column secrets_version;

-- Down Migration

alter table projects add column secrets_version text;
