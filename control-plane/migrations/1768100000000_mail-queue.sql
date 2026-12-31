-- Up Migration

-- Mail's queue (ARCHITECTURE.md, "Mail", decisions 248, 249 and 258): a
-- Message with its signed bytes once, and a delivery for each recipient,
-- which the sender leases through the internal API
-- (control-plane/src/mail/queue.ts).
create table mail_messages (
    id uuid primary key,
    project_id uuid not null references projects (id) on delete cascade,
    -- The host of its deliveries' envelope senders: ours, or the customer's bounce subdomain.
    bounce_host text not null check (length(bounce_host) between 1 and 253),
    from_address text not null,
    subject text not null,
    size_bytes integer not null check (size_bytes > 0),
    -- The signed bytes, sealed with the Project's data key; null once its last delivery has ended.
    sealed bytea,
    created_at timestamptz not null default now()
);

-- Sealed bytes do not compress.
alter table mail_messages alter column sealed set storage external;
create index mail_messages_project on mail_messages (project_id, created_at);

create table mail_deliveries (
    id uuid primary key default gen_random_uuid(),
    message_id uuid not null references mail_messages (id) on delete cascade,
    -- The Project's, here too since deliveries are leased in turns per Account.
    account_id uuid not null references accounts (id) on delete cascade,
    pool text not null check (pool in ('main', 'probation')),
    recipient text not null check (length(recipient) between 3 and 320),
    state text not null default 'queued' check (state in ('queued', 'delivered', 'bounced')),
    -- Leases so far, without those the sender gave back untried.
    attempts integer not null default 0 check (attempts >= 0),
    -- When it may be leased (again); a lease moves it to its own end.
    next_attempt_at timestamptz not null default now(),
    -- The lease that holds it; one that ran out is replaced by the next.
    lease_id uuid,
    -- What the recipient's server answered last, or what went wrong.
    last_code integer,
    last_status text,
    last_response text,
    last_host text,
    encrypted boolean,
    created_at timestamptz not null default now(),
    ended_at timestamptz,
    unique (message_id, recipient),
    check ((state = 'queued') = (ended_at is null))
);

create index mail_deliveries_queued on mail_deliveries (account_id, next_attempt_at) where state = 'queued';

-- When each pool's sender last asked for deliveries: one that has been
-- silent for two minutes has its pool sent by the other.
create table mail_senders (
    pool text primary key check (pool in ('main', 'probation')),
    asked_at timestamptz not null
);

-- Down Migration

drop table mail_senders;
drop table mail_deliveries;
drop table mail_messages;
