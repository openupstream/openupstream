-- Up Migration

-- `oup_admin` is one role per Postgres server (decision 189): its password
-- and whether the server has the cleanup function move from the server's
-- founding Database row to the server. The password is not copied: the
-- control plane generates a new one for each server on its next pass, and
-- the Databases operator applies it (decided with the maintainer,
-- 2026-11-29: only dev clusters run this, no rollout needs the old one).
alter table postgres_servers add column admin_password bytea;
alter table postgres_servers add column cleanup boolean not null default true;
update postgres_servers s set cleanup = d.cleanup from databases d where d.id = s.id;
alter table databases drop column admin_password;

-- Down Migration

alter table databases add column admin_password bytea;
alter table postgres_servers drop column cleanup;
alter table postgres_servers drop column admin_password;
