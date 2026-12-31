-- Up Migration

-- An Account's standing with Mail (ARCHITECTURE.md, "Mail", decisions 243,
-- 251 and 266): its pool, its send limit and whether it is paused. A row
-- from its first Message on.
create table mail_accounts (
    account_id uuid primary key references accounts (id) on delete cascade,
    pool text not null default 'probation' check (pool in ('main', 'probation')),
    -- Of its own; null: the pool's.
    send_limit integer check (send_limit between 0 and 10000000),
    -- Its first Message, or when its last pause was lifted; what was delivered since.
    clean_since timestamptz not null default now(),
    delivered bigint not null default 0,
    paused_at timestamptz,
    pause_reason text check (pause_reason in ('bounces', 'complaints', 'admin')),
    -- The e-mail its owners are still to get.
    notice text check (notice in ('paused', 'lifted')),
    notice_at timestamptz,
    check ((paused_at is null) = (pause_reason is null)),
    check ((notice is null) = (notice_at is null))
);
insert into mail_accounts (account_id) select distinct account_id from mail_deliveries;

-- What its Messages came to, by hour. Of the Account and not of its
-- Projects: deleting a Project gives back neither its limit nor its rates.
create table mail_account_hours (
    account_id uuid not null references accounts (id) on delete cascade,
    hour timestamptz not null,
    what text not null check (what in ('accepted', 'delivered', 'no_address', 'bounced', 'complained')),
    count integer not null check (count > 0),
    primary key (account_id, hour, what)
);
create index mail_account_hours_hour on mail_account_hours (hour);

-- Whose Message it was, for as long as a complaint may come: deleting its
-- Project deletes the Message, not this. A Message counts one complaint.
create table mail_message_accounts (
    message_id uuid primary key,
    account_id uuid not null references accounts (id) on delete cascade,
    complained boolean not null default false,
    created_at timestamptz not null default now()
);
create index mail_message_accounts_created_at on mail_message_accounts (created_at);
create index mail_message_accounts_account on mail_message_accounts (account_id);
insert into mail_message_accounts (message_id, account_id, created_at)
    select m.id, p.account_id, m.created_at from mail_messages m join projects p on p.id = m.project_id;

-- Down Migration

drop table mail_message_accounts;
drop table mail_account_hours;
drop table mail_accounts;
