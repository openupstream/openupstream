-- Up Migration

-- When a Service's or Job's role was last confirmed to be there with its
-- login in its Database (ARCHITECTURE.md, decision 173; ADR-0014). A pass
-- of the control plane asks the Database and sets it; null while nothing
-- has said so, and again from the moment the role's login is taken away.
-- The rows the operators read name a role only once it is ready, so a
-- definition's pods and its pre-deploy run wait for it.
alter table definition_roles add column ready_at timestamptz;

-- The roles there already. One stored in the last minutes may not be in
-- its Database yet and is asked about like a new one.
update definition_roles set ready_at = created_at where active and created_at < now() - interval '5 minutes';

-- What the pass reads, every second.
create index definition_roles_unready on definition_roles (database_id) where ready_at is null and active;

-- Down Migration

drop index definition_roles_unready;
alter table definition_roles drop column ready_at;
