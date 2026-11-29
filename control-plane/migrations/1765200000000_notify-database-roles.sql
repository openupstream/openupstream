-- Up Migration

-- The Databases operator is woken by a change of its rows too
-- (ARCHITECTURE.md, decision 178): they are read from `databases`,
-- `projects` and `definition_roles`, which notify already, and from the
-- callers' own roles (decision 126), which did not.
create trigger database_roles_notify after insert or update or delete on database_roles for each row execute function notify_operator_rows();

-- Down Migration

drop trigger database_roles_notify on database_roles;
