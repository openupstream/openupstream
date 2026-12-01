-- Up Migration

-- One record per minute for equal calls (ARCHITECTURE.md, decision 232):
-- the same Service or Job, Key version, operation, outcome and context
-- within a minute is one row with their number in `calls`, where every
-- call was a row before. `called_at` is the first of them. `context_hash`
-- is the control plane's SHA-256 of the context (empty for none). Rows from
-- before, and those a control plane of the release before still writes,
-- have neither column set and so never meet the unique index.
alter table key_calls
    add column minute timestamptz,
    add column context_hash bytea;
create unique index key_calls_per_minute
    on key_calls (key_id, holder_id, operation, outcome, coalesce(key_version, 0), context_hash, minute);

-- Down Migration

drop index key_calls_per_minute;
alter table key_calls drop column minute, drop column context_hash;
