---
title: Databases
description: Create a Postgres Database for production or development on the Postgres version you choose, connect to it from Services and Jobs, resize and upgrade it, let its storage grow, and restore it to a point in time.
---

A Database is one Postgres instance with a primary in its Home site and a
standby in the other compute Site. What it offers and what it leaves out is
on the [Postgres product page](/postgres/).

## Create

```sh
oup pg create main --memory 512 --storage 10
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--memory <MB>` | 256 | Memory of each instance. It also sets the CPU each instance is guaranteed: a quarter core per GB; with no CPU limit, it also uses idle cores (see [CPU](#cpu)). 256 MB is the smallest. |
| `--storage <GB>` | 1 | Size of each instance's volume. |
| `--site <site>` | the default Site | The Home site, one of `oup sites`. The standby runs in another one. |
| `--tier production\|development` | production | What the server is for; see below. |
| `--postgres-version <major>` | 18 | The Postgres major: 17, 18 or 19. See [Postgres versions](#postgres-versions). |
| `--max-storage <GB>` | none | How far storage may grow by itself. |
| `--no-auto-grow` | | Storage only changes when you resize it. |
| `--no-wait` | | Return before the instances are ready. |

A create is refused when the Sites lack the room for the size you asked
for, instead of leaving a Database that never starts.

`oup pg list` shows each Database with its tier, its Postgres major and how its storage
grows (`auto`, `auto ≤ 40 GB` or `manual`); `oup pg show main` prints one
as JSON. The dashboard's Project page shows a card per Postgres server
with its Postgres major, sizes, Site and usage, and its Databases inside, each with its
state, its own size and how to connect. It creates a Database there, on a
server of its own or on an existing one, resizes and upgrades a server
and deletes a Database.

### CPU

Each instance is guaranteed a quarter core per GB of its memory: 63
millicores at 256 MB, a quarter core at 1 GB, a whole core at 4 GB. It
has no CPU limit:

- **While the machine it runs on has idle cores**, it uses them, so a
  query runs at full speed on a free core.
- **When the machine is busy**, its CPU is divided among everything that
  wants it in proportion to what each is guaranteed. Each gets at least
  its guaranteed CPU, and a share of what is left over.

For example, a machine with 4 cores runs two busy Postgres servers and
nothing else, one with 8 GB of memory and one with 1 GB:

| Postgres server | Guaranteed | Gets while both are fully loaded |
| --- | --- | --- |
| 8 GB | 2 cores | about 3.6 cores |
| 1 GB | a quarter core | about 0.4 core, never less than a quarter core |

Each connection runs on one core at most, a query with parallel workers
on up to three, so a server with few busy connections leaves the rest to
the other. For more guaranteed CPU, give the server more memory; what it uses
of idle cores costs nothing. See also [how CPU is
shared](/docs/concepts/#cpu).

### Production or development

| | Production | Development |
| --- | --- | --- |
| Instances | a primary in the Home site, a standby in another Site | one, in the Home site |
| When a Site fails | the standby takes over | down until its Site is back |
| Backups | continuous, point-in-time restore of the last 14 days | none: its data is lost with its server |
| Read URL (`DATABASE_READ_URL_<NAME>`) | the standby | does not answer: there is no standby |
| Price ([Prices](/docs/billing/#prices)) | €0.030 per GB-hour of memory, €0.20 per GB-month of storage, net | €0.010 per GB-hour, €0.03 per GB-month, net |

A development server is for tests, e2e runs and staging. To give one a
copy of production data, restore a production Database into it:

```sh
oup pg restore main main-staging --tier development
```

`oup pg resize <name> --tier production` adds a standby and starts
backups; `--tier development` removes them, keeping the backups taken so
far.

## Connect

A Service or Job reaches the Databases its deploy names, and no others:

```sh
oup service deploy api --image ghcr.io/acme/api:v3 --port 8080 --database main
```

It then has a URL per named Database in its environment:

- `DATABASE_URL_<NAME>`, with the Database's name in upper case and `-` as
  `_`, for example `DATABASE_URL_MAIN`
- `DATABASE_URL`, for the first Database it names

These variables win over a Secret or Variable of the same name. One that
names no Database gets no URL, holds no database password and cannot open
a connection to a Database at all. A Database
that a Service or Job names cannot be deleted.

### A role of its own

With `--database main` the URL logs in as a Postgres role that belongs to
this Service alone: `svc_api` for a Service `api`, `job_nightly_report`
for a Job `nightly-report`. The role can connect and nothing else. What
it may do, you say in SQL, as the Database's owner:

```sql
-- every table of main: read and change rows, no schema changes
GRANT oup_write_main TO svc_api;
-- or read only
GRANT oup_read_main TO svc_api;
-- or exactly these tables
GRANT SELECT, INSERT, UPDATE ON projects, skills TO job_scraper;
```

The two groups are named after the Database, `-` as `_`: `oup_write_main`
reaches the tables of `main` and nothing else, so a grant in one Database
never opens another. They cover the tables the Database's owner creates,
also later ones; a table another role creates is that role's to grant.
A grant on single tables does not cover later tables: grant again after
a migration, or use `ALTER DEFAULT PRIVILEGES`. A Database created before
these groups had names of their own has `oup_write` and `oup_read`, which
reach every table it has.

A new Database's name has at most 51 characters, so the names of its
groups fit Postgres's limit of 63.

Run the grants where you run your migrations: in a Job that names the
Database as its owner, set as the Service's
[pre-deploy Job](/docs/services/#run-a-job-before-each-deploy), so they
have run before the new version starts.

```sh
oup job deploy migrate --image ghcr.io/acme/api:v3 --database main:owner -- node dist/migrate.js
oup service deploy api --image ghcr.io/acme/api:v3 --database main --pre-deploy migrate
```

The [worker demo](https://github.com/openupstream/openupstream/tree/main/examples#worker)
is a running example: its `migrate` Job creates a table and grants a
Service and two Jobs each the rights it needs on it.

A role exists once a deploy has named the Database, so a grant to
`svc_api` fails before `api` was deployed for the first time. The
platform waits until the role is there before it starts the Service's
containers or its pre-deploy Job, usually a second or two. The role
stays while the Service exists: take the Database off its list and the
role can no longer log in, name it again and it has its grants back.
Delete the Service and its role is deleted, with its grants and with
anything the role itself owns, such as a table it created; a new Service
of that name starts with a role that can connect and nothing else.

### As the owner

`--database main:owner` gives the container the owner's connection, which
can change the schema and drop tables. It is for the migration Job, and
for a small Project that wants to start without writing a grant.

### More than one

`--database` states the whole list, `--add-database` and
`--remove-database` change one entry, `--no-databases` empties it. A
Service's name of more than 59 characters leaves no room for a role name:
name the Database with `:owner`, or shorten the name.

The URL points at PgBouncer, which follows the primary through a failover.
From outside the Project, a Database is reachable from your own machine,
with `oup pg proxy` (below), and from a Cloudflare Worker, through a
tunnel you run as a Service: see
[Cloudflare Workers](/docs/cloudflare-workers/).

### Reading from the standby

Next to each of those variables there is one for the Database's standby:
`DATABASE_READ_URL_<NAME>` and `DATABASE_READ_URL`. Use it for queries that
should not load the primary, such as reports, exports and dashboards.

- It is read-only: a write is refused.
- The standby is a moment behind the primary, usually well under a second.
  Do not use it to read back what you just wrote.
- The standby runs in the other Site, so each query takes a little longer
  than one to the primary.
- It answers only while the standby is up. While the standby restarts,
  queries wait, for up to 30 seconds. After a failover there is no standby
  until the failed Site is back, and connections fail: catch the error and
  use `DATABASE_URL` if the query must run anyway.
- For about half a minute after a failover, the instance that just became
  the primary may still answer.
- A query waits at most 30 seconds for its turn, also when many long
  queries run at once: then it fails, and can be tried again.

### Pooling

PgBouncer runs in transaction mode: a connection to Postgres is yours for
one transaction. Prepared statements work. What belongs to a session does
not: `LISTEN`, advisory locks and `SET`.

### After a failover

Connections to the old primary are dropped. Your application has to
connect again, which connection pools of most drivers do by themselves.

## From your own machine

```sh
oup pg proxy main
oup pg proxy main --access owner --port 5433
```

While it runs, `oup pg proxy` listens on `127.0.0.1:5432` and prints the
URL to give `psql`, a database GUI or a migration tool. Each connection
travels through a WebSocket on port 443, opened with your sign-in, so
nothing needs installing or opening besides `oup`.

You log in with a Postgres role of your own, created the first time you
ask for it; that first start waits a minute or two. The same role and
password come back every time, on any machine. `--access` picks what it
may do:

- `read`, the default: read every table
- `write`: also insert, update and delete rows, not change the schema
- `owner`: act as the Database's owner (`oup_owner_main` for `main`; `app`
  for a Database from before), the role of its owner's connection, so
  migrations work and the tables they create belong to the owner. This
  needs an `oup` released after 0.7.0 for a new Database

`read` and `write` go through PgBouncer, like a Service. `owner` goes to
the primary, so migration tools that take an advisory lock work; it
allows 5 connections at once, which end when the primary restarts or
fails over. Owners and developers may pick any level. When a Member leaves
or is removed, their roles, and those of their API keys, are dropped.

In CI, `OUP_API_KEY` works too, with an Account token or an API key (which
needs `openupstream:write`). Either gets roles of its own, dropped when you
revoke it. For a BI tool, an Account token with a `read` grant on one
Database is enough: `oup token create metabase --expires 365d`, then
`oup token grant metabase read --database main`.

## Resize

```sh
oup pg resize main --memory 1024
oup pg resize main --storage 20
```

- **Storage** only grows. It grows online, without a restart.
- **More memory** needs no restart: both instances get it while they
  run, connections stay open, and the guaranteed CPU grows with it, a
  quarter core per GB. Postgres's `shared_buffers` keeps its size until
  the next restart; until then the added memory is used as the operating
  system's file cache.
- **Less memory** restarts the standby, then the primary. While the
  primary restarts, your connections through the pooler stay open and
  queries wait, for about 15 seconds; a client that gives up sooner (a
  short connect or statement timeout) sees an error. Direct connections
  are closed. Plan for about a minute in all.
- The Database reads `resizing` until both instances have the new size.

What you resize is the Database's **Postgres server**: the running
Postgres that holds it. Each Database comes with a server of its own,
named after it; `oup pg server list` shows them, and
`oup pg server resize main --memory 1024` does the same as above. Usage
is shown and billed per server.

## Postgres versions

A server runs the Postgres major you pick when you create it: 17, 18 or
19. Without `--postgres-version` it is 18, the newest major that has had
its first bug-fix release; the default moves to 19 with 19.1. Minor
versions (security and bug fixes) are installed for you, with a rolling
restart of the instances. A restore runs the major of the backups it
reads.

| Major | Supported by PostgreSQL until |
| --- | --- |
| 17 | November 2029 |
| 18 | November 2030 |
| 19 | November 2031 |

The major changes only when you ask:

```sh
oup pg upgrade main 19
```

- The upgrade runs `pg_upgrade` on the server: **every Database on it is
  down for minutes**, and the server reads `upgrading`. The standby is
  copied anew afterwards. Pick a quiet time.
- There is no way back to the older major. Point-in-time restore does not
  cross the upgrade: a time before it is restored from the old major's
  backups into a new server on the old major, for 14 days after the
  upgrade; a time after it, from the new major's backups, which start with
  a full backup right after the upgrade.
- Run `ANALYZE` in each Database afterwards: `pg_upgrade` does not carry
  the planner's statistics over, and queries can be slow until they are
  gathered again.
- If `pg_upgrade` fails, the server is started again on its old major with
  its data as before, and `oup pg server show` says the upgrade failed.
- `oup pg server upgrade main 19` does the same for a server by its name;
  the dashboard's server card has an Upgrade button.

A major stops being offered for new servers a year before PostgreSQL
stops supporting it. Servers still on it are told at least six months
ahead and upgraded in an announced window before its end of life.

## Storage that grows by itself

Once the fuller of the two volumes is 90% used, storage grows by half, at
least by 1 GB. It is on by default and has no limit unless you set one:

```sh
oup pg resize main --max-storage 40
oup pg resize main --no-auto-grow
```

Storage does not grow while the Account has a Hold, or when it has reached
its maximum. A Database whose volume fills up stops accepting writes until
it has room again. Before that, once it is 90% full and will not grow,
the Project shows the alert `PostgresServerStorageAtMaximum`; see
[Alerts](/docs/alerts/).

## See what it uses

```sh
oup usage
oup usage --instances
```

`oup usage` shows each Postgres server's CPU, memory and storage against
what it was given. Below the server, each of its Databases with its own
size, Postgres's write-ahead log (WAL) and the rest of the storage
(Postgres's own databases, temporary files, the filesystem), so you see
what fills it. `--instances` adds the primary and the standby, each with
its Site, state and restarts. The dashboard shows the same on the
server's card. See [Usage and billing](/docs/billing/#what-a-project-uses-now).

## Restore

A restore creates a new Database that starts as a copy of another one at a
moment you choose. The source keeps running.

```sh
oup pg restore main main-restored --time 2026-11-10T09:30:00Z
```

- Without `--time`, the new Database starts at the latest point the backups
  reach.
- The time has to lie after the source's oldest backup and at least 5
  minutes in the past.
- A deleted Database is restored by its id, which `oup pg delete` prints,
  within the backup retention window of 14 days.
- A development server has no backups of its own: it can be restored only
  to a time it was production.
- The copy runs the Postgres major of the backups it is made from: after an
  upgrade, a time before it gives a server on the old major (see
  [Postgres versions](#postgres-versions)).
- Point your application at the new Database, with its own
  `DATABASE_URL_<NAME>`, once it looks right.

A backup is of a whole Postgres server. Where several Databases share
one (below), restore the server: it becomes a new server with a copy of
every Database it held at that time, each named
`<name>-<the new server's name>`.

```sh
oup pg server restore main --name before-bug --time 2026-11-10T09:30:00Z
```

`oup pg restore` of a Database on such a server is refused, with that
hint.

Backups are kept in a third location that runs neither instance of the
Database.

## Several Databases on one server

A Database runs on a **Postgres server**, which has its memory, storage,
standby and backups. `oup pg create` gives each Database a server of its
own. To save memory and storage, put a second Database on an existing
server instead:

```sh
oup pg create auth --server main
```

It shares the server's sizes and backups, and nothing else:

- It is its own Postgres database, with its own owner and groups
  (`oup_write_auth`, …). A grant in one Database never opens another.
- Its own PgBouncer, which admits only its database.
- A Service or Job reaches it only if its deploy names it
  (`--database auth`), and gets `DATABASE_URL_AUTH` for it.

So a sign-in service can keep its tables apart from the rest of your
app at the cost of one server. What they share: a heavy query in one
slows the other, and a resize or failover is the server's. Resize the
server with `oup pg server resize main --memory 1024`; list servers with
`oup pg server list`. Deleting a Database drops its database and leaves
the server running; its name is free again on that server a few minutes
later, once the database and its roles are gone. A server keeps its
name when the Database it was named after is deleted: to create that
Database anew on a server of its own, name the server
(`oup pg create main --server-name main-2`), or add it back to the old
one (`--server main`).
A server created before Databases could share one takes no second
Database.

## Delete

```sh
oup pg delete main
```

The Database is gone at once, and its Postgres server with its last
Database. Its backups are kept for the retention window, so it can still
be restored into a new Database. `oup pg server delete main` deletes a
server with every Database on it.

## Extensions

pgvector is enabled in every Database.
