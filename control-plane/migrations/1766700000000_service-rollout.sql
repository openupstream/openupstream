-- Up Migration

-- How a Service replaces its pods on a rollout (decision 161): `overlap`
-- (the default, as before) starts a new pod before an old one stops;
-- `stopFirst` stops the old pods first, for an app that must never run
-- twice at once.
alter table services add column rollout text not null default 'overlap' check (rollout in ('overlap', 'stopFirst'));

-- Down Migration

alter table services drop column rollout;
