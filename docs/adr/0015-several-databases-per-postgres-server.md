# ADR-0015: Several Databases in one Postgres server

Date: 2026-11-29
Status: accepted

Designed on 2026-11-29 with the maintainer. Steps 1 to 3 built
(2026-11-29); step 4 (ProjectMatch's install, in its own repository) not
yet. Decision 189 in
`ARCHITECTURE.md` indexes it. It changes what a Database is (decision 51's
restore, 108, 154, 173 and the glossary), see "What it changes".

## Context

A Database is one CloudNativePG `Cluster` with one Postgres database in it,
`app`. Every Database runs two instances and two PgBouncers, each instance
with a memory floor of 256 MB, and a volume of its own.

Porting ProjectMatch needs two sets of tables: ProjectMatch's own and those
of its sign-in service. Only the sign-in service may reach its tables. Two
Databases give that separation, at twice the memory floor, the PgBouncers
and the storage minimum, for a sign-in database that holds a few MB. One
Database with the sign-in tables in a schema of their own does not keep
them apart well enough on this platform: `oup_read` and `oup_write`
(decision 173) are members of `pg_read_all_data` and `pg_write_all_data`,
which reach every table in every schema, and so do the Members' `read` and
`write` roles for `oup pg proxy`.

Postgres itself holds several databases in one server: a connection
belongs to one database, a query cannot name a table of another, and the
right to connect (`CONNECT`) is given per database. Roles, and memberships
in roles, belong to the whole server.

How others name it (docs read 2026-11-29):

| | The running Postgres | What holds the tables | Users |
| --- | --- | --- | --- |
| [Amazon RDS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_CreateDBInstance.html) | DB instance (`DBName` creates the first database) | databases, created with SQL | per instance |
| [DigitalOcean](https://docs.digitalocean.com/products/databases/postgresql/how-to/manage-users-and-databases/) | database cluster (comes with `defaultdb`) | databases, through the API | per cluster |
| [Aiven](https://aiven.io/docs/products/postgresql/howto/create-database) | service (comes with `defaultdb`) | databases, through the API | per service |
| [Neon](https://neon.com/docs/manage/databases) | project and branch (comes with a database) | databases, through the API | per branch |
| [Azure](https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/overview) | flexible server | databases | per server |
| [CloudNativePG](https://cloudnative-pg.io/documentation/current/declarative_database_management/) | `Cluster` | `Database` resources | `managed.roles`, per Cluster |

All of them size, fail over, back up and restore the server as a whole.
None restores one database of a server on its own.

## Decision

### 1. A Database is one Postgres database, in a Postgres server

- A **Postgres server** is the running Postgres of a Project: its memory,
  storage and CPU share, its Home site, its instances, failover and
  failback, its major version, its backups and point-in-time recovery. It
  is the billable Resource (`memory_gb_hours`, storage), in place of the
  Database.
- A **Database** is one Postgres database in a Postgres server. A server
  holds one or more Databases of its own Project. A Database is what
  everything else names, as today: grants, a definition's `databases`,
  `DATABASE_URL_<NAME>`, `oup pg proxy`. So the separation between two
  Databases follows from what each names, also when they share a server.
- A Database's name stays unique in its Project. Nothing moves a Database
  to another server; `pg_dump` and a new Database do.

### 2. A server is created with its first Database and deleted with its last

- `oup pg create main --memory 512 --storage 10` and `POST
  …/databases` with sizes keep working: they create a Postgres server
  named `main` with those sizes and the Database `main` in it. Server
  names are unique in a Project; a server keeps its name when the
  Database it was named after is deleted, so where `main` is taken the
  create is refused (409) and names `--server main` and `--server-name
  <other>` (`serverName` in the API), which names the new server.
- `oup pg create auth --server main` (`server: 'main'` in the API, no
  sizes) adds a Database to an existing server of the Project.
- Deleting a server's last Database deletes the server. A server never
  exists empty, so deleting a Database still ends what it is billed for,
  and no empty server runs unnoticed.
- `oup pg server list`, `resize`, `restore` and `delete` act on servers
  (`…/postgres-servers`). Resizing, the storage that grows by itself, the
  Home site and the major version move from the Database to the server;
  `oup pg resize <database>` resizes the Database's server and says so.
  Deleting a server deletes all its Databases, and is refused (409, naming
  them) while a definition names one of them, as deleting a Database is.
- Who may create, resize and delete servers: what may do so with
  Databases today, a role in the Account. A grant on a Database does not
  extend to its server: a Member with only grants cannot call the
  server's routes. Their Database still shows the server's sizes and its
  `serverId`, read-only, as it did before servers existed (decided while
  building step 1: hiding them would remove fields every client reads,
  for sizes that were never secret).

### 3. Roles and rights are per Database

Postgres's roles belong to the server, so every right the platform gives is
tied to one Database:

- Inside the server, a Database's Postgres database, its owner and its
  group roles are named after the Database's name when it is created, with
  `-` as `_`:
  - the database `<name>` and its owner role `oup_owner_<name>`, the user
    of the owner's URL (in place of `app`);
  - `oup_connect_<name>`, which alone has `CONNECT` on the database;
  - `oup_read_<name>` (reads every table, view and sequence of the
    database) and `oup_write_<name>` (also changes rows; no creating,
    altering or dropping), which the owner may grant.
  These names never change, also not in a restore. A Database name that
  would make one of them longer than Postgres's 63 characters is refused
  on create (names of at most 51 characters). A restored server holds
  its source's Postgres names (section 5), so adding a Database to a
  server where a Postgres database or role of its name exists already is
  refused (409, naming it); another Database name does.
- `oup_read_<name>` and `oup_write_<name>` are built from privileges in
  that database, not from `pg_read_all_data` and `pg_write_all_data`:
  default privileges of the owner role (`ALTER DEFAULT PRIVILEGES FOR
  ROLE oup_owner_<name> …` on tables, sequences and schemas), so they
  cover what the owner creates, now and later. An `owner` session acts as
  the owner role, as today, so what a migration creates is covered. What
  another role creates (a Service's role with `CREATE` on a schema of its
  own) is not: its creator grants it. On a server, nothing is a member of
  `pg_read_all_data` or `pg_write_all_data`, and they get no `CONNECT`
  (decision 154 stays for servers from before).
- A Service's or Job's role stays one per server, `svc_<name>` and
  `job_<name>` (decision 173), so Postgres can still tell which Service
  ran a query. For each Database of the server that its definition names
  with `own`, it is a member of that Database's `oup_connect_<name>`, and
  of nothing else. What it may do in each Database is that Database's
  owner's SQL, one Database at a time:

  ```sql
  -- in main, as its owner
  GRANT oup_write_main TO svc_api;
  -- in auth, as its owner
  GRANT oup_write_auth TO svc_auth;
  ```

  A definition that stops naming one Database of the server loses that
  `oup_connect_<name>`; its role can no longer log in once it names none
  of the server's Databases. The rest of decision 173's lifecycle (grants
  stay while the Service exists, deleted with it) holds per Database: the
  cleanup function lives in each Database and is called in each one the
  role was in.
- A Member's or token's roles for `oup pg proxy` stay one per Member,
  Database and level (decision 126, already unique in the server): a
  member of `oup_connect_<name>` and, by level, of `oup_read_<name>`,
  `oup_write_<name>` or the owner role.
- The control plane's own role (`oup_admin`, decision 173) is one per
  server, with `CONNECT` on each of its Databases, and can do nothing but
  call the cleanup function and the setup function below.

### 3a. How a Database is set up in a running server (Open question 44)

CloudNativePG runs SQL only when it bootstraps a Cluster
(`postInitSQL`, `postInitTemplateSQL`, `postInitApplicationSQL`). Its
1.31 resources cover most of a Database added later: the `Database`
resource creates the database with its owner, extensions (pgvector) and
`permissions.connect`, and managed roles create the owner and the three
groups. Two steps need a superuser and are in no resource: the owner's
ADMIN on `oup_read_<name>` and `oup_write_<name>` (managed roles have no
admin option), and the cleanup function owned by `oup_cleaner`. Read in
CloudNativePG's source (v1.31.0-rc1, `api/v1/database_types.go`,
`cluster_types.go`, `internal/management/controller/roles/postgres.go`),
since its docs site renders only in a browser.

Chosen with the maintainer (2026-11-29): **the superuser's part is put
into `template1` once, at bootstrap, as functions**, and every database
created later is a copy of `template1`, so it has them:

- At a new server's bootstrap: `oup_cleaner` and `oup_admin` once per
  server (`postInitSQL`), and in `template1` (`postInitTemplateSQL`) the
  schema `oup` (the superuser's, closed to `PUBLIC`) with two functions:
  - `oup.setup()`, owned by the superuser, `SECURITY DEFINER`, `SET
    search_path = pg_catalog`, no arguments: it takes the names from
    `current_database()` (refusing anything that is not a Database's name)
    and gives the owner ADMIN on its two groups (`WITH ADMIN TRUE, INHERIT
    FALSE, SET FALSE`), the owner's default privileges for the groups
    (`USAGE` on schemas, `SELECT` for read, rows and sequences for
    write), and `USAGE` on `public`. Only `oup_admin` may execute it.
  - `oup.drop_owned(role_name)`, owned by `oup_cleaner`, as today.
- Per Database, declaratively: managed roles for the owner (with the two
  groups in its `inRoles`), `oup_connect_<name>`, `oup_read_<name>` and
  `oup_write_<name>`, and the owner added to `oup_cleaner`'s `inRoles`;
  a `Database` resource with the owner, pgvector and `CONNECT` for
  `oup_connect_<name>` and `oup_admin`. Once it exists, the control plane
  calls `SELECT oup.setup()` in it as `oup_admin`, and the Database is
  `ready` only after that call succeeded. Calling it again changes
  nothing.
- A new server's first Database needs no call: CloudNativePG creates its
  database and owner at bootstrap (`initdb`'s `database` and `owner`),
  `postInitSQL` its three groups and the server's two roles, and
  `postInitApplicationSQL` grants `CONNECT` and runs `SELECT oup.setup()`
  as the superuser, right after `template1` was prepared. Its owner is
  then not a managed role, as `app` is not today, so CloudNativePG never
  reconciles the owner's memberships. Built that way in step 1
  (2026-11-29) and tried on CloudNativePG 1.31.0-rc1: the owner had ADMIN
  on its groups, an `owner` role acting as it created tables that the
  read role read and a Service's role wrote after the owner's grant, and
  there was no `app` role. A Database added later (step 2) has an owner
  made by managed roles, hence the next point.
- The groups are in the owner's `inRoles` because CloudNativePG revokes
  every membership of a managed role that its `inRoles` does not list
  (`REVOKE … FROM …` as the superuser, whose grants these are). Listed,
  it grants them once without ADMIN, and `oup.setup()`'s `GRANT` gives
  the same membership row ADMIN.

Tried on a local Postgres 17 (2026-11-29), with the statements
CloudNativePG would run done by hand: both functions were copied into
two new databases, owned as they were in `template1`; `oup.setup()` run
as `oup_admin` gave each owner ADMIN on its own groups only; each owner
granted its write group to a Service's role, which then wrote in that
Database and covered a table in a schema created later, while a role
with write in `auth` and read in `main` could only read in `main`; a
role without `oup_connect_auth` was refused at connect; `main`'s owner
could neither connect to `auth` nor grant `auth`'s groups, nor call,
drop or replace `oup.setup()`; the owner's membership listed in
`inRoles` kept ADMIN after `oup.setup()`'s grant, and one not listed was
revoked by a superuser `REVOKE` until the owner had granted it on; a
second call was harmless; `oup.drop_owned` took away a Service role's
table grants (its group memberships go with the role when it is
dropped, and without `CONNECT` they reach nothing).

Tried on CloudNativePG 1.31.0-rc1 (2026-11-29), on a throwaway one-node
k3s 1.33 in Docker with the Barman Cloud plugin 0.15.1 and an S3 store in
the cluster, CloudNativePG doing every step that is declarative here:

- At bootstrap `template1` is prepared before the application database
  is created: the first Database had both functions from the start, so
  it takes the same `oup.setup()` call as any later one.
- A `Database` resource added `auth` to the running server with its
  owner, pgvector and `CONNECT` for `oup_connect_auth` and `oup_admin`
  only; it had both functions, owned as in `template1`.
- `oup.setup()` turned the memberships CloudNativePG made from the
  owner's `inRoles` into ADMIN ones; the access checks above gave the
  same results; `oup_admin`'s call of `oup.drop_owned` took a role's
  grants in `main` away.
- Through ten reconcile passes of the managed roles, the owners kept
  ADMIN and the Services' roles kept the memberships their owners had
  granted. CloudNativePG tries to revoke each of the latter on every
  pass, as with today's single Database: Postgres answers with a
  `WARNING` (`has not been granted membership … by role "postgres"`) and
  changes nothing, which is log noise per membership and pass.
- A backup restored into a new Cluster had both Databases, a row written
  after the backup, the functions in `template1`, and every membership
  and grant, and the same access. CloudNativePG's `recovery` bootstrap
  names `app` as its database and owner unless told otherwise and
  creates both when they are missing, so a restore names one of the
  source's Databases and its owner (section 5).

Turned down:

- A superuser login (`enableSuperuserAccess`) for the control plane: a
  superuser password in every Project's namespace, and full superuser
  over the network, where `COPY … PROGRAM` is a shell on the instance.
- The operator running psql inside the primary over its local socket, as
  `kubectl cnpg psql` does: `pods/exec` in every Project's namespace,
  which RBAC cannot narrow to the Database's pods.
- A login role with `CREATEROLE` for the setup: it could create login
  roles of its own, and still needs the function for the cleanup.
- The owner with `CREATEROLE`: customers' roles outside the platform,
  which decision 173 turned down.

Decided while building step 2 (2026-11-29):

- `oup_admin` is one role per server, so its password is one per server:
  `postgres_servers.admin_password`, with `postgres_servers.cleanup`
  (whether the server has the cleanup function). First kept on the
  server's founding Database row, then moved to the server (decided with
  the maintainer, 2026-11-29); the move generated a new password per
  server rather than copying the old one, since only dev clusters ran
  the earlier layout.
- A Service's or Job's role rows stay one per definition and Database,
  each with its Secret; where a definition has rows in two Databases of
  one server, the second gets the first's password, so both Secrets hold
  the one Postgres role's.
- A server records its bootstrap database (`initdb_name`), which its
  Cluster names for good, and its deleted Databases' Postgres names
  (`retired_postgres_names`): the operator keeps their owner and groups
  absent once CloudNativePG has dropped the database (no `Database`
  resource names it any more; CloudNativePG drops a managed role only at
  a change of the Cluster, so one tried before would fail and stay), and no new Database on that server may take such a name until
  it is freed (below).
- A retired name is free again once Postgres has neither its database
  nor its roles (a control-plane pass asks as `oup_admin`), decided with
  the maintainer on 2026-11-29: reusing a name is what users expect. The
  bootstrap database's owner stays while the server lives, as
  CloudNativePG sets its password at every promotion, and its groups are
  managed roles (adopted at first) so they can go with it; a new
  Database of that name gets the bootstrap owner back as its owner, with
  its password copied from the server's founding row. Tried on
  CloudNativePG 1.31.0-rc1 on a throwaway k3s: the bootstrap database
  deleted, its groups dropped and its owner kept, then a new Database of
  its name made with that owner, set up, the old table gone and the
  other Database untouched.
- `serverName` (`--server-name`) names the server a create makes; where
  the name is taken by a server that lives on, the create is refused
  with a 409 that names `server` and `serverName`, as section 2 planned.
- Deleting a Database from a server that lives on drops its Postgres
  database (the CloudNativePG `Database` resource is removed, with the
  reclaim policy `delete`). The Members' and tokens' roles for it stay in
  the server, without `CONNECT` anywhere, until the server goes: they
  are named by their rows' ids, not by the Database, so nothing reuses
  them.

### 4. A Pooler per Database

- Each Database keeps its own two Poolers (`rw` and, with a standby, `ro`,
  decision 157), both pointing at its server's instances. A Pooler serves
  only its own Database: PgBouncer's own `pg_hba` (the Pooler's
  `pgbouncer.pg_hba`) admits that one database name and refuses others.
- The egress policies of decision 173 stay per Database and select its
  Poolers: a container whose definition names `main` but not `auth`
  cannot open a connection to `auth`'s Poolers.
- The instances are shared. A definition that names any Database of the
  server may reach the instances directly, which session features
  (`LISTEN`, advisory locks, `SET`) need; there, `CONNECT` (only through
  `oup_connect_<name>`) is what keeps it out of the server's other
  Databases.
- A single Pooler per server would save one PgBouncer pair per further
  Database (about 10 to 20 MB each) and allow nothing more: Postgres has
  no query across databases through any pooler; `postgres_fdw` and
  `dblink`, which would, are not offered.

### 5. Backups and restores are per server

- A server has one `ObjectStore` and one archive, as a Database has today:
  `s3://<bucket>/<cluster id>/project-<project id>/db-<server id>/`.
- A restore restores a server, never a Database: `restoreFrom: {serverId,
  targetTime?}` on creating a server, `oup pg server restore <server>
  --name <new> [--time …]`. It creates a new server (new id) with every
  Database the source had at that time, as new Databases named
  `<source Database's name>-<new server's name>` (`main` restored as
  `before-bug` gives `main-before-bug`); inside, their Postgres names,
  roles and grants are the source's. The restored Cluster's `recovery`
  bootstrap names the source's oldest Database and its owner
  (`database: <name>`, `owner: oup_owner_<name>`); without them
  CloudNativePG creates an `app` database and login role in every
  restored server. Before anything is created, the
  restore is refused (409, naming them) when one of those names is
  longer than a Database name may be or is taken in the Project; a
  shorter or other `--name` does. Nothing in the API, `oup` or the
  dashboard speaks of restoring a Database.
- A deleted Database is restored by restoring its server to a time before
  the delete.
- Built so (2026-11-29): the copies keep their source's order; the first
  gets the new server's id, under which `oup_admin`'s password is kept; the
  server's retired names are the source's but those of Databases it brings
  back (deleted after the target time). A restore of a Database
  (`restoreFrom.databaseId`) stays for a server that held no other
  Database at the target time, so restores of servers from before work as
  they did. A deleted server's backups are kept for the retention
  window (decision 60), as a deleted Database's are today.

### 6. Servers and Databases from before

- The migration gives every existing Database a server of its own, with
  the Database's id as the server's id, so the Cluster, its Secrets, the
  ObjectStore's path and the Poolers keep their names (`db-<id>`), and
  moves the sizes, the Home site and the restore fields to the server.
- Such a server keeps its layout (the database `app`, owner `app`,
  `oup_read`, `oup_write` and decision 154's `CONNECT` for the predefined
  roles) and takes no second Database: a role that `app`'s owner made a
  member of `oup_read` would read all of a second Database it may connect
  to. A Project that wants to share a server creates a new one. The only
  installation with such Databases in use is the Incus dev cluster, whose
  `projectmatch-test` is created again (as ADR-0014 section 5 already
  plans).

### 7. Build order

1. Postgres servers as rows and resources, the migration from section 6,
   the API, `oup pg server`, the sdk and the dashboard; a new server's
   layout from section 3 (with one Database, which is what a create
   without `--server` gives).
2. A second Database on a server (`--server`): the per-Database setup in
   a running server, its Poolers and policies, the per-Database roles.
3. Restores of servers (section 5), in place of restores of Databases.
4. ProjectMatch's install: ProjectMatch and its sign-in service as two
   Databases on one server.

## What it changes

Contradicts, and once built supersedes, these decisions:

- Glossary: a Database was "one Postgres instance". It becomes one
  Postgres database, in a Postgres server, which is the Resource billed.
- Decision 51 and 108: a restore is a new Database from a Database's
  archive. It becomes a new server from a server's archive.
- Decision 154: `CONNECT` for `pg_read_all_data` and `pg_write_all_data`
  on the application database. A new server gives `CONNECT` only to
  `oup_connect_<name>`.
- Decision 173: the group roles `oup_connect`, `oup_read`, `oup_write`
  once per Database become `…_<name>` per Database and are built on
  default privileges, so the grants in customers' SQL name the Database
  (`GRANT oup_write_main TO svc_api`). Docs, demos and ProjectMatch's
  install change with it.
- `ARCHITECTURE.md`'s "One CloudNativePG `Cluster` per Database" becomes
  one per Postgres server.

## Consequences

- Two Databases on one server cost one server's memory, CPU share and
  storage floor, plus a PgBouncer pair. ProjectMatch's sign-in tables no
  longer take a server of their own.
- Separation between Databases on one server: Postgres refuses to connect
  without `CONNECT`, and a container that does not name a Database cannot
  reach its Poolers. It shares with the server's other Databases: memory,
  CPU, `max_connections`, failover and every restart, resize and major
  upgrade. A heavy query in one Database slows the others, and the
  server's restore brings all of them back to the same time.
- A grant names its Database, which is one more word in every grant, and
  is what keeps a grant made in one Database out of the others.
- `oup_read_<name>` and `oup_write_<name>` cover what the owner creates,
  not what another role creates, which `pg_read_all_data` did. A customer
  who creates tables as a Service's role grants them on.
- Restoring one Database alone is not offered. Taking one Database back
  means restoring its server under a new name and copying the data over.
- A function owned by the superuser that `oup_admin` may call is in
  every Database of a new server (section 3a). Its body is fixed and
  takes no arguments, but it runs as the superuser, so a change to it is
  reviewed as one to the superuser's rights. Only the platform creates
  databases from `template1`.
- Two kinds of server layout exist until the servers from before are
  gone, and the operator keeps both.
