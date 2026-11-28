-- Up Migration

-- Keys (ARCHITECTURE.md, decision 167; docs/adr/0012-keys.md): a symmetric
-- key of a Project whose material never leaves the control plane. A Key
-- marked deleted is pending deletion: it keeps its name and its versions
-- for 7 days, so it can be restored, and the cleanup erases it after that.
-- Like a Secret it needs the Project's data key, which wraps its versions.
create table keys (
    id uuid primary key default gen_random_uuid(),
    project_id uuid not null references projects (id) on delete cascade,
    name text not null check (name ~ '^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'),
    created_at timestamptz not null default now(),
    deleted_at timestamptz,
    unique (project_id, name),
    foreign key (project_id) references project_data_keys (project_id) deferrable initially deferred
);

-- As for every Resource, none for an Account with a Hold (account-holds).
create trigger keys_account_not_held before insert on keys
    for each row execute function resource_account_not_held();

-- A Key's versions: `rotate` adds one. Encrypting uses the newest, and a
-- ciphertext names the version that decrypts it, so none is ever removed
-- while its Key lives. `material` is 32 random bytes sealed with the
-- Project's data key, bound to the Key and the version
-- (control-plane/src/keys/store.ts).
create table key_versions (
    key_id uuid not null references keys (id) on delete cascade,
    version integer not null check (version > 0),
    material bytea not null,
    created_at timestamptz not null default now(),
    primary key (key_id, version)
);

-- Down Migration

drop table key_versions;
drop trigger keys_account_not_held on keys;
drop table keys;
