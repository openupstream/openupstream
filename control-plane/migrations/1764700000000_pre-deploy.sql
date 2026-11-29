-- Up Migration

-- A Service's pre-deploy Job (ARCHITECTURE.md, decision 173;
-- docs/adr/0014-a-container-reaches-the-databases-its-definition-names.md):
-- the Job that is run, and waited for, before each rollout of the Service.
-- `pre_deploy_seq` counts the Service's deploys with one; the run of a
-- deploy is named after it. `pre_deploy_state` is that run's: `pending`
-- until it is started, `running`, then `succeeded` or `failed`; the
-- Services operator leaves the Service as it is unless it is `succeeded`
-- or null. A Job that a Service names cannot be deleted.
alter table services
    add column pre_deploy_job_id uuid references jobs (id),
    add column pre_deploy_seq bigint not null default 0,
    add column pre_deploy_state text check (pre_deploy_state in ('pending', 'running', 'succeeded', 'failed')),
    add column pre_deploy_run text;

create index services_pre_deploy_job on services (pre_deploy_job_id) where pre_deploy_job_id is not null;

-- Down Migration

drop index services_pre_deploy_job;
alter table services drop column pre_deploy_run, drop column pre_deploy_state, drop column pre_deploy_seq, drop column pre_deploy_job_id;
