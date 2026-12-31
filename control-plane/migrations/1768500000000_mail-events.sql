-- Up Migration

-- Delivery events, the Suppression list and the webhook (ARCHITECTURE.md,
-- "Mail", decisions 250 and 263).
create table mail_events (
    id bigint generated always as identity primary key,
    project_id uuid not null references projects (id) on delete cascade,
    message_id uuid not null references mail_messages (id) on delete cascade,
    -- Null for a complaint that hides its recipient, about a Message with several.
    recipient text,
    type text not null check (type in ('accepted', 'delivered', 'deferred', 'bounced', 'complained')),
    bounce text check (bounce in ('address', 'undeliverable', 'refused', 'expired')),
    response text,
    code integer,
    status text,
    host text,
    encrypted boolean,
    happened_at timestamptz not null default now(),
    check ((type = 'bounced') = (bounce is not null))
);
create index mail_events_project on mail_events (project_id, id);
create index mail_events_message on mail_events (message_id, id);
create index mail_events_recipient on mail_events (project_id, lower(recipient), id);
create index mail_events_happened_at on mail_events (happened_at);

-- For the purge of Messages whose events are gone.
create index mail_messages_created_at on mail_messages (created_at);

-- A recipient's complaint counts once.
alter table mail_deliveries add column complained_at timestamptz;

create table mail_suppressions (
    id bigint generated always as identity primary key,
    project_id uuid not null references projects (id) on delete cascade,
    address text not null check (address = lower(address)),
    reason text not null check (reason in ('bounced', 'complained')),
    created_at timestamptz not null default now(),
    unique (project_id, address)
);
create index mail_suppressions_project on mail_suppressions (project_id, id);

create table mail_webhooks (
    project_id uuid primary key references projects (id) on delete cascade,
    url text not null,
    -- Sealed with the Project's data key, as is the one it replaced, which signs beside it for a day.
    secret bytea not null,
    old_secret bytea,
    old_secret_until timestamptz,
    created_at timestamptz not null default now(),
    last_success_at timestamptz,
    -- While calls fail, one at a time tests it, the next at next_call_at.
    failures integer not null default 0,
    failing_since timestamptz,
    last_error text,
    next_call_at timestamptz not null default now(),
    check ((old_secret is null) = (old_secret_until is null)),
    check ((failures = 0) = (failing_since is null))
);

-- The events a webhook has not been sent yet.
create table mail_webhook_events (
    event_id bigint primary key references mail_events (id) on delete cascade,
    project_id uuid not null references mail_webhooks (project_id) on delete cascade,
    -- Failures of this event while others were taken; see control-plane/src/mail/webhooks.ts.
    refusals integer not null default 0,
    failed_at timestamptz,
    next_attempt_at timestamptz not null default now(),
    -- A call is on its way until then.
    leased_until timestamptz,
    created_at timestamptz not null default now()
);
create index mail_webhook_events_project on mail_webhook_events (project_id, failed_at nulls first, event_id);
create index mail_webhook_events_created_at on mail_webhook_events (created_at);

-- Down Migration

drop table mail_webhook_events;
drop table mail_webhooks;
drop table mail_suppressions;
alter table mail_deliveries drop column complained_at;
drop index mail_messages_created_at;
drop table mail_events;
