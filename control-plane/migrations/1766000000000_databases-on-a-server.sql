-- Up Migration

-- Several Databases on one Postgres server (ARCHITECTURE.md, decision 189,
-- ADR-0015 step 2).
--
-- `setup_at`: when `oup.setup()` ran in the Database. The bootstrap runs it
-- for a server's first Database; the control plane calls it for one added
-- later. Every Database from before is set up already (or needs none).
--
-- `objects_removed_at`: when the cleanup removed the Kubernetes objects of
-- a Database deleted from a server that lives on (its Poolers, Secrets and
-- CloudNativePG Database resource). A Database deleted with its server has
-- them removed with the server's.
--
-- A server's `initdb_name`: the Postgres database its bootstrap created,
-- which the Cluster names for as long as it lives, also once that Database
-- is deleted. `retired_postgres_names`: the names of its deleted Databases,
-- whose roles the operator keeps absent and which no new Database on it
-- may take.
alter table databases add column setup_at timestamptz;
alter table databases add column objects_removed_at timestamptz check (objects_removed_at is null or deleted_at is not null);
update databases set setup_at = created_at;
update databases set objects_removed_at = now() where deleted_at is not null;
create unique index databases_server_id_postgres_name_key on databases (server_id, postgres_name) where deleted_at is null;

alter table postgres_servers add column initdb_name text check (initdb_name ~ '^[a-z][a-z0-9_]{0,50}$');
alter table postgres_servers add column retired_postgres_names text[] not null default '{}';
update postgres_servers s set initdb_name = d.postgres_name from databases d where d.id = s.id and s.layout = 'databases';

-- Down Migration

alter table postgres_servers drop column retired_postgres_names;
alter table postgres_servers drop column initdb_name;
drop index databases_server_id_postgres_name_key;
alter table databases drop column objects_removed_at;
alter table databases drop column setup_at;
