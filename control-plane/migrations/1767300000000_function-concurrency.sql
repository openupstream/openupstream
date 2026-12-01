-- Up Migration

-- Admission per Function (ARCHITECTURE.md, "Functions"; decision 227): at
-- most `concurrency` requests of a Function run at once in each runner
-- replica, one per compute Site; one more is answered 429. The range is
-- the runner's (function-runner/src/config.rs).
alter table functions add column concurrency integer not null default 10 check (concurrency between 1 and 100);

-- Down Migration

alter table functions drop column concurrency;
