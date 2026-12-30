---
title: Postgres
description: Managed Postgres 17, 18 or 19 hosted in Germany. One instance per Database with a standby in a second site, automatic failover, point-in-time recovery and pgvector.
---

A Database is one Postgres instance of your own, running in two sites. The
primary runs in its Home site, Falkenstein by default, and a streaming
standby runs in the Frankfurt region.

## What you get

- **A standby in a second site.** Replication is asynchronous. When the
  primary's site fails, the standby takes over by itself.
- **Connection pooling.** Your Services connect through PgBouncer in
  transaction mode, which follows the primary through a failover.
- **Backups and point-in-time recovery.** Continuous backups go to a third
  location that runs neither instance. You restore to any moment of the
  last 14 days, into a new Database, also for a Database you deleted. A
  server holding several Databases is restored as a whole.
- **Development servers.** For tests and staging, a server can run one
  instance with no standby and no backups, at a lower price, and switch to
  production when you need it.
- **Resizing without a migration.** Memory and storage change through one
  command, and both grow without a restart. Each instance is guaranteed a quarter core per GB of memory and
  uses idle cores beyond that, with no CPU limit. Storage grows online, and by itself as the Database fills up,
  unless you turn that off or set a maximum.
- **A read URL on the standby.** Queries that should not load the primary,
  such as reports and exports, can go to the standby through a connection
  string of their own, at no extra cost. They read data a moment old.
- **A role per Service.** A Service or Job reaches only the Databases its
  deploy names, each with a Postgres role of its own that can do what you
  grant it in SQL, or as the Database's owner for migrations. A migration
  Job can run before every deploy of a Service.
- **Access for people and tools.** Members and Account tokens can be
  given one Database at `read`, `write` or `owner` level, without the rest
  of the Project: an analyst or a BI tool reads one Database through
  `oup pg proxy`, with a Postgres role of its own that is dropped when
  they leave or the token is revoked.
- **Several Databases on one server.** A Database comes with a Postgres
  server of its own, or shares an existing one to save memory and storage:
  each keeps its own owner, roles and pooler, so one service's tables stay
  out of another's reach. The server is what is sized, backed up and
  billed.
- **See what it uses.** The dashboard and `oup usage` show each server's
  CPU, memory and storage, its storage split into each Database's size,
  Postgres's write-ahead log and the rest. When storage is nearly full and
  will not grow by itself, the Project shows an
  [alert](/docs/alerts/).
- **The Postgres version you choose.** Postgres 17, 18 or 19 (18 unless you
  pick another). Minor releases are installed for you; the major changes
  only when you upgrade, with one command or a button, and a major is
  offered until a year before PostgreSQL stops supporting it.
- **pgvector** is enabled in every Database.
- **Always on.** A Database never sleeps, so the first query is as fast as
  the next. The smallest size is 256 MB of memory and 1 GB of storage.

## What to know before you use it

- **Writes are not synchronous across sites.** If a whole site fails, the
  last seconds of writes can be lost. In a failover test on a development
  cluster no acknowledged write was lost and writes were back after about
  90 seconds.
- **Session features need a direct connection.** `LISTEN`, advisory locks
  and `SET` do not work through transaction pooling.
- **A Database is reachable from its own Project**, its Services and Jobs,
  **and from your own machine with `oup pg proxy`**, through a tunnel on
  port 443. [Cloudflare Workers](/docs/cloudflare-workers/) reach it through
  a Cloudflare Tunnel that you run as a Service. Nothing faces the internet
  on Postgres's port, so other tools that cannot run `oup`, such as a
  hosted BI tool, cannot connect.
- **Storage only grows.** It cannot be made smaller again.
- **Reducing memory restarts both instances** one after the other.
  Connections through the pooler are held meanwhile and queries wait about
  15 seconds. Adding memory does not restart them.
- **CPU follows memory.** There is no separate CPU size: each instance
  is guaranteed a quarter core per GB and has no CPU limit, so it also
  uses the idle cores of its machine. When the machine is busy, its CPU is
  divided in proportion to what each is guaranteed, never below that
  ([an example](/docs/databases/#cpu)). For more guaranteed CPU, give the
  Database more memory.
- **A major upgrade takes the server down for minutes**, with every
  Database on it, and cannot be undone. Point-in-time restore to before
  the upgrade comes from the old major's backups, for 14 days.
- **No scale to zero.** An idle Database costs its memory and storage.

## Billing

Per Postgres server, by memory (GB-hours of the configured size, which
includes the CPU that comes with it) and storage (GB-hours). Production
and development servers each have prices of their own. A production
server's standby and backups are included in the unit price, and
Databases sharing a server cost nothing extra. The smallest production
server, 256 MB and 1 GB, costs €5.68 net in a 730-hour month; see
[Prices](/docs/billing/#prices).

## How to use it

```sh
oup pg create main --memory 512 --storage 10
```

A Service or Job that names the Database on its deploy (`--database
main`) then finds it in `DATABASE_URL`, as a Postgres role of its own. The [Databases guide](/docs/databases/) covers connecting,
resizing, upgrading, failover and restoring.
