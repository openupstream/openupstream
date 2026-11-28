-- Up Migration

-- The record of the key API's calls (ARCHITECTURE.md, decision 169;
-- docs/adr/0012-keys.md): who encrypted or decrypted with which Key, when,
-- with which outcome and context. Never a plaintext or a ciphertext. Kept
-- 30 days (the cleanup). Calls above the rate limit are not rows each:
-- one row, `rate-limited`, holds how many there were in a minute (`calls`).
-- `holder_name` is the Service's or Job's name when it called, which a
-- later reader still needs once it is deleted.
create table key_calls (
    id bigint generated always as identity primary key,
    key_id uuid not null references keys (id) on delete cascade,
    key_version integer,
    holder text not null check (holder in ('service', 'job')),
    holder_id uuid not null,
    holder_name text,
    operation text not null check (operation in ('encrypt', 'decrypt')),
    outcome text not null check (outcome in ('ok', 'forbidden', 'pending-deletion', 'invalid', 'cannot-decrypt', 'rate-limited')),
    calls integer not null default 1 check (calls > 0),
    context jsonb,
    called_at timestamptz not null default now()
);
create index key_calls_by_key on key_calls (key_id, id desc);
create index key_calls_by_time on key_calls (called_at);

-- Down Migration

drop table key_calls;
