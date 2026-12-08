-- Up Migration

-- Which cluster's folder in the backup bucket holds a server's archive
-- (ARCHITECTURE.md, decisions 149 and 235): the id of the cluster the server
-- last had a ready instance in, set by the cleanup pass. After a whole
-- cluster is lost and these rows are restored into a new one, it names the
-- lost cluster, and the Databases operator creates the server again from
-- that folder. Null: never ready yet, or from before this column.
alter table postgres_servers add column archive_cluster_id text;

-- Down Migration

alter table postgres_servers drop column archive_cluster_id;
