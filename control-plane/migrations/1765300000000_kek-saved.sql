-- Up Migration

-- Which key-encryption keys an admin has confirmed to have saved outside
-- the cluster (ARCHITECTURE.md, decision 180). The key is in no backup, so
-- the dashboard shows the installation's admins a task until this row
-- exists for the key the control plane runs with. A row per key id: a
-- rotated key has none, so the task opens again. `confirmed_by` is
-- madAuth's subject, `confirmed_email` the address the session carried.
create table kek_saved (
    kek_id text primary key check (length(kek_id) > 0),
    confirmed_by text not null,
    confirmed_email text,
    confirmed_at timestamptz not null default now()
);

-- Down Migration

drop table kek_saved;
