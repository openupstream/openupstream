-- Up Migration

-- Grants on Mail domains (ARCHITECTURE.md, "Mail", decisions 242 and 262): a
-- Service or a Job of the Mail domain's Project may send from it. A grant
-- goes with its Mail domain and with its Service or Job. Having any grant
-- gives a Service's or Job's pods their identity towards the mail API.
create table mail_grants (
    mail_domain_id uuid not null references mail_domains (id) on delete cascade,
    service_id uuid references services (id) on delete cascade,
    job_id uuid references jobs (id) on delete cascade,
    created_at timestamptz not null default now(),
    check ((service_id is null) <> (job_id is null))
);
create unique index mail_grants_service on mail_grants (mail_domain_id, service_id) where service_id is not null;
create unique index mail_grants_job on mail_grants (mail_domain_id, job_id) where job_id is not null;
create index mail_grants_by_service on mail_grants (service_id) where service_id is not null;
create index mail_grants_by_job on mail_grants (job_id) where job_id is not null;
create trigger mail_grants_notify after insert or update or delete on mail_grants for each row execute function notify_operator_rows();

-- A call repeated with the same idempotency key within 24 hours answers the
-- Message of the first (control-plane/src/mail/send.ts); the hash of what
-- was sent tells a repeat from another Message under the same key.
alter table mail_messages
    add column idempotency_key text,
    add column request_hash bytea,
    add constraint mail_messages_idempotency check ((idempotency_key is null) = (request_hash is null));
create unique index mail_messages_idempotency_key on mail_messages (project_id, idempotency_key) where idempotency_key is not null;

-- Down Migration

drop index mail_messages_idempotency_key;
alter table mail_messages drop constraint mail_messages_idempotency, drop column request_hash, drop column idempotency_key;
drop trigger mail_grants_notify on mail_grants;
drop table mail_grants;
