# ADR-0022: Postgres major versions

Date: 2026-12-01
Status: accepted

Decided on 2026-12-01 while working independently (the maintainer's
request, skill `work-independently`). Decisions 216 and 217 in
`ARCHITECTURE.md` index it. It builds decision 162 and changes one part
of it: a new server no longer always gets the newest major. It settles
Open question 12.

## Context

Until now every Postgres server ran one image, PostgreSQL 17
(`postgresImage` in the operator's DatabaseConfig). Decision 162 designed
the rest: the major is shown, changes only when the customer asks, by
CloudNativePG's offline in-place upgrade, the new major's backups in a
folder of their own, and an end-of-life notice. None of it was built.

The facts this decision rests on (2026-12-01):

- **PostgreSQL** supports a major for five years
  ([versioning policy](https://www.postgresql.org/support/versioning/)):
  15 until November 2027, 16 until 2028, 17 until 8 November 2029, 18
  until 14 November 2030, 19 (released 19 November 2026, at 19.0) until
  November 2031. 14 reached its end of life on 12 November 2026.
- **CloudNativePG** 1.31 (the clusters run 1.31.0-rc1) supports 15 to 19
  and publishes `standard` images of each major with pgvector. Its
  [offline in-place major upgrade](https://cloudnative-pg.io/docs/current/postgres_upgrades)
  starts when the Cluster is given an image of a higher major: every
  instance stops, a Job `<primary>-major-upgrade` runs `pg_upgrade --link`,
  the replicas are cloned again. The webhook refuses a downgrade (it
  compares with `status.pgDataImageInfo.majorVersion`). If the Job fails,
  giving the Cluster its old image back is the rollback: the data
  directory was not changed. `pg_upgrade` makes a new system with timeline
  1, so its WAL can overwrite the old major's in the same archive; the
  docs say to change Barman's `serverName` together with the image, and
  that point-in-time recovery does not cross the upgrade.
- **Others.** RDS offers 13 to 18, upgrades in place with snapshots before
  and after, and restores to before the upgrade on the old engine; at end
  of life it charges for Extended Support. Cloud SQL offers 9.6 to 18,
  default 18, in place, auto-upgrades after 12 months' notice. Neon offers
  14 to 19, default 18, no in-place upgrade. Supabase, DigitalOcean,
  Heroku and Crunchy Bridge upgrade in place with `pg_upgrade` and minutes
  of downtime, and upgrade remaining servers after notice at end of life;
  DigitalOcean and Crunchy stop offering a major for new servers 6 and 18
  months before its end of life. Only Neon offers 19 so far; most default
  to 18.

## Decision

**Decision 216: which majors, and the choice.**

1. A new Postgres server is created on a major the customer picks:
   `postgresVersion` in the API (`POST …/databases`), `--postgres-version`
   in `oup pg create`, a field in the dashboard's form. The platform offers
   **17, 18 and 19** (`POSTGRES_VERSIONS` in the SDK). Three majors, as
   decision 162 wanted at most: each is an image to keep current and an end
   of life to carry through.
2. **The default is 18**, the newest major that has had its first minor
   release (x.1). 19.0 is offered for those who want it, but a major in its
   first weeks has its first bug fixes and extension releases still to come;
   the default moves to 19 with 19.1, as RDS, Cloud SQL and Heroku add a
   major only around its x.1.
3. A restore runs the major of the backups it reads; it cannot change the
   major (CloudNativePG's recovery bootstraps the same major).
4. The major is shown wherever a server or Database is (API, `oup pg list`
   and `oup pg server list`, the dashboard's card and overview), with
   `upgrading` as a state while an upgrade runs.
5. **Images.** The DatabaseConfig names one image per major
   (`postgresImages`, CloudNativePG's `standard` trixie images, pinned by
   digest), and the operator refuses to start without one for every offered
   major. A server on a major without an image is reported invalid and its
   Cluster is left as it is. Our own `images/postgres` is dropped: the
   standard images have pgvector for every major (Open question 12). The
   image of 17 keeps its digest, so no running server restarts with this
   change.
6. **End of life**, as decision 162 says, with dates now: a major leaves
   `POSTGRES_VERSIONS` (no new servers) a year before its end of life;
   customers are told at least six months before it, in the dashboard and
   by e-mail, and servers still on it are upgraded in an announced window
   before it. Nothing ends before November 2029 (17), so the notice is not
   built yet; the build order keeps it.
7. The platform's own servers stay on 17 (a fixed row in the SDK); upgrading
   them is a runbook's step when 17 approaches its end.

**Decision 217: the upgrade.**

1. `PATCH …/postgres-servers/{id}` (or `…/databases/{id}`) with
   `postgresVersion`, `oup pg upgrade <name> <major>`, `oup pg server
   upgrade`, or the dashboard's Upgrade button with a confirmation. Only to
   a newer offered major (a downgrade is refused, as CloudNativePG refuses
   it), only from `ready` (not during another upgrade, a restore or a
   resize), and on its own in the request. The same major again changes
   nothing. A held Account may upgrade: it costs nothing more.
2. The operator gives the Cluster the new major's image and, in the same
   change, the Barman Cloud plugin a new `serverName`: each major's archive
   is `<cluster>-pg<major>` in the server's ObjectStore, except the major
   the server was created with, which keeps the Cluster's name
   (`archive_version`), so no existing server changes. While the Cluster
   still runs the older major (`status.pgDataImageInfo.majorVersion`), the
   operator removes the server's ScheduledBackup; created again once the
   upgrade is done and both instances run the plugin, it takes the new
   major's first base backup at once (`immediate`).
3. **Restoring across the upgrade.** A restore to a time before the
   latest upgrade reads the previous major's archive and makes a server on
   that major, up to the upgrade (less the five minutes WAL may lag); a
   time after it reads the new archive, from its first base backup. Only
   the latest upgrade's previous major can be restored, and only while its
   archive is kept.
4. **The old archives** are deleted the retention window (14 days) after
   the upgrade finished, by the control plane's cleanup pass, so no
   customer data is kept longer than the retention says; with a server's
   deletion, every major's archive goes.
5. **A failed `pg_upgrade`** is undone by the control plane: its cleanup
   pass follows each upgrade until the Cluster runs the new major with a
   ready instance (recorded as finished), or the Job
   `<primary>-major-upgrade` has failed. Then the server is given its
   previous major back, the operator renders the old image and archive,
   CloudNativePG takes that as the rollback, and the API shows the failure
   (`failedUpgrade`) until the next upgrade.

## Consequences

- An upgrade takes every Database on the server down for minutes (the
  instances stop, `pg_upgrade --link` runs, the standby is cloned again,
  which takes as long as copying the data). PgBouncer cannot hold clients
  that long. The customer picks the time; nothing upgrades on its own
  before an end of life.
- Point-in-time recovery has a gap: from the upgrade until the new major's
  first base backup finishes, no restore point exists (the API says so,
  with the time the new backups start). A first base backup of a large
  server takes as long as copying it to the bucket.
- `pg_upgrade` does not carry the planner's statistics over: the CLI and
  the dashboard tell the customer to run `ANALYZE`.
- The old major's archive is kept up to 14 days after the upgrade, a
  second copy in the bucket, so backup storage of a server roughly doubles
  for two weeks. A second upgrade within those days keeps the first one's
  archive until the second one's window ends (at most 28 days), and only
  the major right before the current one can be restored.
- The failure path relies on CloudNativePG's naming of the upgrade Job and
  its rollback, which this repository tests with a fake Kubernetes; a real
  `pg_upgrade` failure was not provoked on a cluster.
- Three images to keep pinned and updated, and from November 2028 on an end
  of life to carry through every year.
- 19.0 is offered before its first minor release: a customer who picks it
  takes the newest major's early bugs, which the default avoids.
- The control plane reads each upgrading server's Cluster and its Jobs once
  per cleanup pass, which its ClusterRole already allows.

Rejected:

- **Only the newest major for new servers** (decision 162 as written):
  simplest, but a customer moving an application from another provider's
  17 or 18, or whose extensions lag, could not match it, and 19.0 would be
  every new server's default before its first fix.
- **More majors (15 to 19, as RDS and Cloud SQL).** Each is an image and an
  end of life to carry; 15 ends in November 2027 and 16 in 2028, so they
  would have to be withdrawn again within months. `pg_dump` from an older
  major restores into a newer one, so a migration does not need them.
- **CloudNativePG's `ClusterImageCatalog`** instead of images in the
  DatabaseConfig: the major becomes a field of the Cluster and minor
  updates a change of the catalog, but it is a second place to keep in step
  with the control plane's list, the existing Clusters would move from
  `imageName` to a catalog reference, and the DatabaseConfig already
  carries per-install settings.
- **Keeping one archive across the upgrade:** CloudNativePG warns that
  timeline 1 of the new system can overwrite the old one's WAL, and a
  restore could not tell which major a backup needs.
- **Upgrading by logical replication into a new server** (online, as
  Crunchy's or a blue/green deployment): new connection details for every
  Service, more moving parts; decision 162 rejected it already.
- **No restore to before the upgrade:** simpler, but an upgrade that turns
  out wrong for the application could then only be undone by a dump taken
  beforehand. RDS restores to before the upgrade on the old engine, and the
  old archive exists anyway until it is deleted.
- **Leaving a failed upgrade to the platform team's runbook:** the server
  would stay down until someone acts; giving the old image back is what
  CloudNativePG documents as the rollback, and it loses nothing.
