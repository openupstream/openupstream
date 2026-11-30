# ADR-0018: Postgres tiers and storage prices

Date: 2026-11-30
Status: accepted

Decided on 2026-11-30 with the maintainer. Decisions 200, 201 and 202 in
`ARCHITECTURE.md` index it; it settles Open question 46. Decisions 200
and 201 are built; decision 202 sets a price and a trigger, with nothing
to build.

## Context

Decision 195 bills CPU as configured, and a Database's CPU (250m per GiB
on each instance, decision 151) as part of its memory price. Decision 198
priced Services' CPU near cost, so the margin must come from Postgres
and storage. Until now a Postgres server's memory and storage were billed
in the same units as a Service's memory and a Bucket's bytes
(`memory_gb_hours`, `storage_gb_hours`). The billing service sets one
price per unit (decision 74), so a server could not be priced apart from
a Service or a Bucket.

What a Postgres server costs us per GB, at list prices (a 64 GB server
with two NVMe disks at about €74 a month, decision 1; Hetzner Object
Storage at €6.49 a month for the first TB, then about €8.70 per TB):

| | Memory per GB-hour | Storage per GB-month |
|---|---|---|
| With a standby and backups | ≈ €0.008 (two instances' memory and CPU, every sellable byte reserved) | ≈ €0.045 (two RAID 1 copies ≈ €0.024, backups ≈ €0.02) |
| One instance, no backups | ≈ €0.004 | ≈ €0.012 (one RAID 1 copy) |

The disk figure assumes about €12 per TB of usable NVMe per server and
month, the price of adding disks; while the servers' disks have room,
which they do since the servers are sized for memory, the extra cost is
close to nothing.

### Backups are bigger than the database

A point-in-time restore needs a base backup from before the target time
and every WAL file since. Barman Cloud takes full base backups only, so
the bucket holds every base backup that some moment in the window still
needs, plus all WAL over the window (WAL is larger than the change: the
first change of a page after a checkpoint writes the whole page). gzip
shrinks both. For a 10 GB database (about 4 GB per compressed base
backup, about 0.5 GB of compressed WAL a day, both assumptions):

| Base backups | Retention | Kept | × DB size | Cost per DB-GB-month |
|---|---|---|---|---|
| daily (until now) | 7 days | ~8 full + 7 days WAL | ~3.6× | ≈ €0.031 |
| daily | 30 days | ~31 full + 30 days WAL | ~14× | ≈ €0.12 |
| weekly | 7 days | ~2 full + up to 14 days WAL | ~1.5× | ≈ €0.013 |
| weekly | 14 days | ~3 full + up to 21 days WAL | ~2.5× | ≈ €0.02 |
| weekly | 30 days | ~6 full + up to 37 days WAL | ~4× | ≈ €0.035 |

Daily base backups with weeks of retention would cost more than any
competitive storage price. Fewer base backups make a restore replay more
WAL: up to a week's with weekly ones, minutes to hours by the write rate.

### What others charge (November 2026, running 24/7, storage apart)

| Provider | 1 GB memory, per month | Standby | Storage per GB-month | Backups |
|---|---|---|---|---|
| [Fly.io Managed Postgres](https://fly.io/docs/mpg/overview) | $38 (Basic, shared-2x) | always | $0.28, replicated | included |
| [DigitalOcean](https://docs.digitalocean.com/products/databases/postgresql/details/pricing/) | $15.15; ≈ $30.30 with a standby | extra node | $0.21 beyond 10 GB included | daily + PITR, included |
| [Render](https://render.com/docs/postgresql-refresh) | $19 (Basic-1gb) | Pro and up | $0.30 per instance | PITR 3–7 days, included |
| [Neon](https://neon.com/pricing) | ≈ $19.35 (0.25 CU at $0.106 per CU-hour) | no | $0.35 | $0.20 per GB of WAL kept |
| [Railway](https://docs.railway.com/pricing/plans) | $10 per used GB + CPU | no | $0.15 | none managed |

Plans without a standby are common for tests and staging: Render's
Basic, Heroku's Essential and Standard, Aiven's Hobbyist.

### Buckets

A Bucket's bytes are three full copies, one per Site on the compute
servers' RAID 1 NVMe (decision 25): ≈ €0.036 per GB-month once disk has
to be bought, more raw disk per byte than a Database (6 against 4).
Object storage elsewhere is about €0.009 to €0.015 per GB-month, but in
one location. Reselling Hetzner Object Storage was looked at: at most
100 buckets and 200 S3 credentials per Hetzner account, credentials
created only by hand in the Cloud Console, and one location, so it would
need an S3 gateway of our own (Buckets as folders, our own keys) and
would make every Bucket depend on one Site. Garage is built for data on
HDDs with metadata on SSD; on HDD storage servers (e.g. Hetzner SX65,
4 × 22 TB, about €104 a month at launch) three copies cost ≈ €0.004 per
GB-month, but three such servers cost about €300 a month before any
Bucket is stored, which pays only beyond about 35 TB.

## Decision

**Decision 200: Postgres in units of its own.** A Postgres server's
memory and storage are billed as `postgres_memory_gb_hours` and
`postgres_storage_gb_hours`, net €0.030 per GB-hour and €0.20 per
GB-month (€0.000274 per GB-hour), the standby, the CPU and the backups
included. Backups are always on: WAL archived continuously, a base
backup every week (Sunday 03:00 UTC, the first at creation) and 14 days
of point-in-time restore. Services' and Jobs' memory stays
`memory_gb_hours`, Buckets' bytes `storage_gb_hours`. The units are
metered from the server's row, in the tier it has when the hour is
metered; events from before stay in the old units.

**Decision 201: a development tier.** A Postgres server has a `tier`,
`production` (the default: as before) or `development`: one instance in
its Home site, one PgBouncer there (preferred, not required), no WAL
archiving and no ScheduledBackup. It is billed as
`postgres_dev_memory_gb_hours` and `postgres_dev_storage_gb_hours`, net
€0.010 per GB-hour and €0.03 per GB-month, 2.5 times our cost. The tier
is set when the server is created (`tier` on a new Database or a server
restore, `--tier` in `oup`, a field in the dashboard) and changed with
PATCH, both ways. To production needs room for a standby outside the
Home site and counts as a grow (a held Account may not). To development
removes the standby, the read Pooler and the ScheduledBackup; the
ObjectStore and the backups already taken stay, so the server can still
be restored to a time it was production, until it is deleted and its
retention window has passed. A development server can be created as a
restore of a production server's backups, e.g. a staging copy of
production data. A server restore takes its source's tier unless told
otherwise. Platform Databases stay production.

**Decision 202: Buckets stay on Garage.** Garage keeps three copies on
the compute servers' NVMe while those have room; Bucket storage is
priced at net €0.020 per GB-month (`storage_gb_hours`), near what object
storage with copies in more than one place costs elsewhere. Garage moves
to HDD storage servers, one per Site, once Buckets hold 2 TB or Garage
uses more than half of the free volume group of any Site's compute
server, whichever comes first. Hetzner Object Storage stays the backup
target only (decision 27).

### Tried on the Incus dev cluster (2026-11-30)

From `main` (#203, #206, #207), in a Project of its own, deleted after:

- The migration gave every existing server `production`; their
  ScheduledBackups took the weekly schedule and their ObjectStores 14
  days, and no pod restarted.
- `oup pg create e2e --tier dev`: a Cluster of one instance with no
  plugin, one PgBouncer in the Home site, an ObjectStore, no
  ScheduledBackup and no read Pooler.
- To production: a standby in the other Site, the archiver, two
  PgBouncers of each type, a ScheduledBackup; `oup` waited 41 s
  (resizing, degraded, ready). Back to development: one instance, the
  read Pooler and the ScheduledBackup deleted, the ObjectStore kept,
  15 s with a short restart of the primary.
- Two faults, fixed: the ScheduledBackup created with the archiver took
  its immediate base backup while the pods restarted and failed
  ("requested plugin is not available"), the next a week away; the
  operator now creates it once every instance pod runs the plugin's
  sidecar (#206). The Cluster's `ContinuousArchiving` condition could
  not tell: it stayed True after the archiver was removed, and on a
  development server CloudNativePG reports archiving as working while
  its archive command uploads nothing. And `oup` printed ready before
  the operator applied a new tier, as the state compared only sizes
  (#207). With #206 deployed, a second promotion's first base backup
  completed.
- The 15:00 UTC hour billed the server, development by then, as
  `postgres_dev_memory_gb_hours` 0.18 (256 MB for the 43 minutes it
  existed) and `postgres_dev_storage_gb_hours` 0.72; the platform's and
  ProjectMatch's servers in `postgres_memory_gb_hours` and
  `postgres_storage_gb_hours`. The hour's minutes as production were
  billed as development, by the tier at metering time, as decided.

## Consequences

- Every Postgres price covers its cost about 3.7× (production memory),
  4.4× (production storage) and 2.5× (development). With a standby, 1 GB
  of memory and 10 GB of storage cost €23.90 a month, against $30.30 at
  DigitalOcean and $40.80 at Fly.io; without one, €7.60 against $22 at
  Render and $22.85 at Neon.
- Four new units in the usage events' check and the SDK (0.15.0), and a
  price for each in the private billing service; none for Postgres in
  `memory_gb_hours` or `storage_gb_hours` any more.
- A restore may replay up to a week of WAL. A write-heavy database's
  backups can outgrow what its storage price covers; then a measured
  unit for backup storage, as Neon's "history", is the next step, not
  making backups optional.
- A development server is down while its Home site is, and its data is
  lost with its server or volume; nothing restores it or undoes its
  delete unless it was production before; its read URL does not
  answer. `oup`'s help and the dashboard's tier field say so; the API
  does not.
- A tier change rolls the server's instances: production adds an
  instance (cloned from the primary) and the archiver, development
  removes one. The ScheduledBackup of a server made production is
  created only once its instance pods run the plugin's sidecar: tried
  on the Incus dev cluster, one created at once took its first backup
  before the restarted pods had the plugin, and it failed. The operator deletes a development server's
  ScheduledBackup and read Poolers, which needs `delete` on those kinds.
- A server that turned development keeps its old backups without the
  plugin's retention running, so they stay until the server is deleted
  and its window has passed.
- Bucket storage is priced below its cost once the NVMe has to grow; the
  trigger moves Garage to HDD before then. Moving needs HDD servers at
  OVH in Limburg and at netcup, which are not checked yet.
