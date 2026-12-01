-- Up Migration

-- A Postgres server's major version (decision 220). Every server so far
-- runs 17, the one image the platform had. `archive_version` is the major
-- whose backups are archived under the Cluster's own name; each major it is
-- upgraded to archives under `<cluster>-pg<major>`, since pg_upgrade starts
-- a new system on timeline 1. The latest upgrade's previous major stays
-- restorable until its archive is deleted, the retention window after the
-- upgrade (`old_archives_deleted_at`). A restore reads the archive that
-- holds its target time and runs that archive's major.
alter table postgres_servers
    add column postgres_version integer not null default 17 check (postgres_version between 10 and 99),
    add column archive_version integer not null default 17,
    add column previous_postgres_version integer,
    add column upgraded_at timestamptz,
    -- Its Cluster ran the new major, or the upgrade failed and was undone.
    add column upgrade_finished_at timestamptz,
    add column failed_upgrade_version integer,
    add column failed_upgrade_at timestamptz,
    add column old_archives_deleted_at timestamptz,
    -- A restore's source archive (Barman's server name), when not the source's Cluster name.
    add column restore_server_name text,
    add constraint postgres_servers_versions_check
        check (archive_version <= postgres_version and (previous_postgres_version is null or previous_postgres_version < postgres_version));

-- Down Migration

alter table postgres_servers
    drop constraint postgres_servers_versions_check,
    drop column restore_server_name,
    drop column old_archives_deleted_at,
    drop column failed_upgrade_at,
    drop column failed_upgrade_version,
    drop column upgrade_finished_at,
    drop column upgraded_at,
    drop column previous_postgres_version,
    drop column archive_version,
    drop column postgres_version;
