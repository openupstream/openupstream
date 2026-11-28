-- Up Migration

-- Grants on Keys (ARCHITECTURE.md, decision 168; docs/adr/0012-keys.md): a
-- Service or a Job of the Key's Project may encrypt, decrypt or both with
-- it. The levels are not ordered. A grant goes with its Key and with its
-- Service or Job. Having any grant gives a Service's or Job's pods their
-- identity towards the key API (a ServiceAccount and a projected token).
create table key_grants (
    key_id uuid not null references keys (id) on delete cascade,
    service_id uuid references services (id) on delete cascade,
    job_id uuid references jobs (id) on delete cascade,
    access text not null check (access in ('encrypt', 'decrypt', 'both')),
    created_at timestamptz not null default now(),
    check ((service_id is null) <> (job_id is null))
);
create unique index key_grants_service on key_grants (key_id, service_id) where service_id is not null;
create unique index key_grants_job on key_grants (key_id, job_id) where job_id is not null;
create index key_grants_by_service on key_grants (service_id) where service_id is not null;
create index key_grants_by_job on key_grants (job_id) where job_id is not null;

-- Down Migration

drop table key_grants;
