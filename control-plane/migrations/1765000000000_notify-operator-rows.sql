-- Up Migration

-- Wakes the Services and Jobs operators when what they apply may have
-- changed (ARCHITECTURE.md, decision 178): every statement that writes one
-- of the tables their rows are read from sends a notification on the
-- channel `operator_rows`, which each control-plane replica listens on
-- (src/db/changes.ts). A long-poll of an operator then compares the rows
-- with what the operator has, so a write that changes nothing in them wakes
-- no pass. Postgres sends a notification only when the transaction
-- commits, and one per transaction for the same channel and payload.
create function notify_operator_rows() returns trigger language plpgsql as $$
begin
    perform pg_notify('operator_rows', '');
    return null;
end;
$$;

create trigger services_notify after insert or update or delete on services for each statement execute function notify_operator_rows();
create trigger jobs_notify after insert or update or delete on jobs for each statement execute function notify_operator_rows();
create trigger projects_notify after insert or update or delete on projects for each statement execute function notify_operator_rows();
create trigger databases_notify after insert or update or delete on databases for each statement execute function notify_operator_rows();
create trigger definition_roles_notify after insert or update or delete on definition_roles for each statement execute function notify_operator_rows();
create trigger key_grants_notify after insert or update or delete on key_grants for each statement execute function notify_operator_rows();

-- Down Migration

drop trigger key_grants_notify on key_grants;
drop trigger definition_roles_notify on definition_roles;
drop trigger databases_notify on databases;
drop trigger projects_notify on projects;
drop trigger jobs_notify on jobs;
drop trigger services_notify on services;
drop function notify_operator_rows();
