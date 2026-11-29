-- Up Migration

-- How long each deploy of a Service took, step by step (ARCHITECTURE.md,
-- decision 177). The statement that stores a Service's change adds the
-- row; the deploy-times pass (src/services/deploy-times.ts) fills in the
-- rest from Kubernetes' own timestamps once the Service is running, or
-- closes it with another outcome.
--
-- `requested_at`: when the API request arrived; `stored_at`: when the
-- change was written, after the registry answered. `pre_deploy_seq`: the
-- deploy number of a Service with a pre-deploy Job, null without one.
-- `pods_created_at` to `last_ready_at`: the new pods (created after the
-- change), the steps of the first one and the last one's Ready time.
-- `image_pull_seconds`: the kubelet's own figure for the first pod, 0 when
-- the image was already on the node. `finished_at`: when the pass saw the
-- deploy end. A row outlives its Service (`service_id` null), so the
-- history stays, and goes with its Project once the cleanup has removed
-- that.
create table service_deploys (
    id bigserial primary key,
    service_id uuid references services (id) on delete set null,
    project_id uuid not null references projects (id) on delete cascade,
    requested_at timestamptz not null,
    stored_at timestamptz not null default now(),
    pre_deploy_seq bigint,
    pre_deploy_started_at timestamptz,
    pre_deploy_finished_at timestamptz,
    pods_created_at timestamptz,
    scheduled_at timestamptz,
    started_at timestamptz,
    ready_at timestamptz,
    last_ready_at timestamptz,
    new_pods integer,
    image_pull_seconds double precision,
    finished_at timestamptz,
    outcome text check (outcome in ('running', 'superseded', 'pre-deploy-failed', 'timed-out', 'deleted'))
);

create index service_deploys_open on service_deploys (service_id) where outcome is null;
create index service_deploys_requested on service_deploys (requested_at);

-- Down Migration

drop table service_deploys;
