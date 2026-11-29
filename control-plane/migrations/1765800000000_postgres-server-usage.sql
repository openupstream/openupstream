-- Up Migration

-- Usage of a Postgres server (ARCHITECTURE.md, decision 189): the server
-- is what runs and is sized, so its memory, storage and CPU are metered
-- under its own kind and id. Events from before stay `database`, under the
-- same id (each server took its Database's).
alter table usage_events drop constraint usage_events_resource_kind_check;
alter table usage_events add constraint usage_events_resource_kind_check
    check (resource_kind in ('database', 'postgres_server', 'bucket', 'service', 'job'));

-- Down Migration

alter table usage_events drop constraint usage_events_resource_kind_check;
alter table usage_events add constraint usage_events_resource_kind_check
    check (resource_kind in ('database', 'bucket', 'service', 'job')) not valid;
