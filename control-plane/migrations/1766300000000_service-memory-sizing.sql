-- Up Migration

-- A Service's memory request follows its measured use (decision 193, step
-- 4); its limit stays memory_mb, which it pays for.
--   memory_request_mb: what the sizing pass wants its pods to request now,
--     resized in place; null while there is not an hour of history (then
--     the limit).
--   template_memory_request_mb: what its pod template requests, taken over
--     from memory_request_mb only when a deploy rolls the Service anyway,
--     so a sizing change never restarts a pod; null: the limit.
--   memory_sized_since: when its history began: its creation, or the last
--     change of memory_mb.
alter table services add column memory_request_mb integer check (memory_request_mb > 0);
alter table services add column template_memory_request_mb integer check (template_memory_request_mb > 0);
alter table services add column memory_sized_since timestamptz not null default now();
update services set memory_sized_since = created_at;

-- Down Migration

alter table services drop column memory_sized_since;
alter table services drop column template_memory_request_mb;
alter table services drop column memory_request_mb;
