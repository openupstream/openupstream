-- Up Migration

-- What happened to a Project's Services and Jobs (decision 203, ADR-0019):
-- each stop of a container the events pass (src/events/record.ts) saw, kept
-- 30 days. `kind`: `out_of_memory` (stopped at its memory limit), `crashed`
-- (exited with a code other than 0), `exited` (a Service's process exited
-- with 0, which is a stop too), `evicted` (the kubelet removed the pod, e.g.
-- for its disk). `resource_id` names the Service or Job (no foreign key: the
-- event outlives a deleted Resource until its 30 days are over); `instance`
-- is the pod's name after the Resource's id, as the usage names it.
-- `pod_uid`, `container` and `finished_at` make an event unique, so a pass
-- that sees the same stop again records nothing.
create table resource_events (
    id bigserial primary key,
    project_id uuid not null references projects (id) on delete cascade,
    resource_kind text not null check (resource_kind in ('service', 'job')),
    resource_id uuid not null,
    instance text not null,
    kind text not null check (kind in ('out_of_memory', 'crashed', 'exited', 'evicted')),
    exit_code integer,
    reason text,
    message text,
    happened_at timestamptz not null,
    recorded_at timestamptz not null default now(),
    pod_uid uuid not null,
    container text not null,
    unique (pod_uid, container, happened_at)
);

create index resource_events_project on resource_events (project_id, happened_at desc);
create index resource_events_happened on resource_events (happened_at);

-- Down Migration

drop table resource_events;
