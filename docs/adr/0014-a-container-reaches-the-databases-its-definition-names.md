# ADR-0014: A container reaches the Databases its definition names, with a role of its own

Date: 2026-11-29
Status: proposed

Designed on 2026-11-29 with the maintainer. Built: the pre-deploy Job
(section 4), the group roles, the Databases a definition names with a
role of its own (sections 1 and 2) and the network (section 3, from the
customers' containers' side; see there), the deletion of a deleted
definition's roles and the dashboard's forms. Decision 173 in
`ARCHITECTURE.md` indexes it. It settles Open question 36 and replaces
decision 97's "every Service and Job gets every Database's URL".

## Context

Every Service and Job of a Project gets `DATABASE_URL` and
`DATABASE_URL_<NAME>` for every live Database of the Project, with the
password of `app`, the role that owns the Database (decision 97). Every
pod of the Project can also open a connection to every Database's Pooler
(decision 89). Decision 97 named the alternative, binding Databases to
Services and Jobs explicitly, and left it for later, as a filter.

Decision 170 (ADR-0013) made a container's Secrets and Variables what its
definition names. The Databases stayed as they were, which the port of
ProjectMatch shows the cost of (2026-11-29):

- Its apply worker drives a browser against third-party pages and takes
  its work from the API. On AWS that host has no database access at all.
  Here its container holds the owner's connection string of the
  Database: whoever takes over the worker can read and drop every table.
- Its scraper has a role of its own on AWS (`app_scraper`) that can
  change a few tables. Here it is the owner too.
- Postgres cannot tell which Service ran a query: all of them are `app`.

What exists and is reused: a Member's own Postgres roles for
`oup pg proxy` (decision 126, ADR-0005). The control plane generates a
role's password, seals it and writes it into a Kubernetes Secret; the
Databases operator adds the role to the Cluster through CloudNativePG's
`managed.roles`, with its rights as memberships in Postgres's predefined
roles (`pg_read_all_data`, `pg_write_all_data`); the Pooler accepts it.

How others do it (docs read 2026-11-29):

| | Bound per workload | Restricted roles from the platform | Network limited per workload |
| --- | --- | --- | --- |
| [Heroku Postgres](https://devcenter.heroku.com/articles/heroku-postgresql-credentials) | yes: `addons:attach --credential` per app | named credentials that start with `CONNECT` only; grants are the customer's SQL | not stated |
| [Fly Managed Postgres](https://docs.fly.io/postgres/cluster-configuration.md) | yes: `fly mpg attach` per app | Schema Admin, Writer, Reader, for the whole cluster | no (the organization's network) |
| [Render](https://render.com/docs/blueprint-spec) | yes: `fromDatabase` per variable | no | no (account and region) |
| [Railway](https://docs.railway.com/guides/variables) | yes: a reference variable | no | not stated |
| [Cloud Run with Cloud SQL](https://docs.cloud.google.com/sql/docs/postgres/iam-authentication) | yes | the service account is the database user; grants are SQL | yes, by IAM |
| [Amazon ECS with RDS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.IAMDBAuth.IAMPolicy.html) | yes: `secrets` per container | an IAM role tied to one database user; grants are SQL | not read |
| [DigitalOcean App Platform](https://docs.digitalocean.com/products/app-platform/how-to/manage-databases/) | per component or for the whole app | one `db_user` per component; grants are SQL | per app |
| [Neon](https://neon.com/docs/reference/cli-roles) | no binding | `read_only`, `read_write` | not read |

None creates a role per attachment and also limits the network per
workload. For running something privileged before a new version starts:
Heroku's release phase, Render's pre-deploy command and Fly's
`release_command`.

Shapes weighed with the maintainer:

1. Name a Database with a level the platform grants (`read`, `write`,
   `owner`), as Fly and Neon do, plus a fourth level for the customer's
   own grants. Works without SQL. Turned down: two ways to give
   permissions, and whoever sees the three levels takes them for all
   there is.
2. Named credentials created ahead of a deploy and referenced by it
   (Heroku). Turned down: roles become things of their own to manage,
   two Services can share one, and Postgres again cannot tell them apart.
3. The customer's own role and connection string in a Secret. Turned
   down: the platform would hand out a credential beside the one the
   container uses.
4. A role per Service and Job that the platform creates with no rights,
   and one place where rights are given: the customer's SQL, run with the
   owner's rights before the new version starts. Chosen.

## Decision

### 1. A definition names its Databases (decision 173)

A Service and a Job get a third list beside `secrets` and `variables`:

- **`databases`**: the Databases of its Project that its containers
  reach, each with how: as a role of its own (the default) or as the
  Database's owner.

A container's environment has a Database's URLs only if its definition
names the Database. One that names none gets no `DATABASE_URL`, holds no
database password and cannot open a connection to any Database. There is
no project-wide option, as for Secrets.

- `oup service deploy api --image … --database main` names `main` with
  the Service's own role. `--database main:owner` names it with the
  owner's. The flags work as those of decision 170: `--database` states
  the whole list and `oup` prints what a deploy takes away,
  `--no-databases` empties it, `--add-database` and `--remove-database`
  change one entry, and a deploy without any leaves the list.
- The API: `databases: [{name, access: 'own' | 'owner'}]` in `POST` and
  `PATCH` of `…/services` and `…/jobs`, replaced whole, returned with the
  Service or Job.
- A definition may only name a Database that exists (409), and a Database
  that a definition names cannot be deleted (409, naming them), as a
  Secret cannot.
- The URLs keep their names (decision 97, 157): `DATABASE_URL_<NAME>` and
  `DATABASE_READ_URL_<NAME>` for each named Database. `DATABASE_URL` and
  `DATABASE_READ_URL` are the first one's in the definition's list, no
  longer the Project's oldest Database's.
- A Service that later needs a Database is deployed again with it named;
  its pods restart once, with the URLs.

### 2. A role of its own, with no rights until SQL gives them

- For each Database a definition names with `own`, the platform creates
  one Postgres role in that Database: `svc_<name>` for a Service,
  `job_<name>` for a Job, the name with `-` as `_`. The name does not
  change, so the customer's SQL can rely on it. A Service or Job whose
  name is longer than 59 characters cannot name a Database this way
  (Postgres's names end at 63).
- Role names starting with `svc_`, `job_` and `oup_` are the platform's
  in a Database. Where the customer's SQL already made a role of a name
  the platform needs, the deploy that would create it is refused (409,
  naming the role), and nothing is changed about that role.
- The role can connect and nothing else. Its password is generated by
  the control plane, sealed with the Project's data key and written into
  a Kubernetes Secret of its own, as a Member's role's is; the pod reads
  it through a `secretKeyRef`, so it is in no other container.
- What the role may do is the customer's SQL and nothing else. The
  platform gives a role no rights on tables, and takes none away. There
  is one place to look.
- A role of a Service or Job is a member of `oup_connect`, a group role
  the platform keeps in every Database, which is what lets it connect.
- So that the common case is one line, every Database has two more group
  roles the platform keeps: `oup_read` (reads every table) and
  `oup_write` (reads every table and changes rows; no creating, altering
  or dropping), which cover tables created later too. The owner may
  grant them, and must be the one who does (a grant by a superuser is
  taken away again):

  ```sql
  -- everything, rows only
  GRANT oup_write TO svc_api;
  -- or exactly these tables
  GRANT SELECT, INSERT, UPDATE ON projects, skills TO job_scraper;
  ```

- `owner` is not a level of rights among others: it is the account that
  gives the rights. It is for the Job that changes the schema and runs
  the grants, and for a small Project that wants today's behaviour. A
  definition that names a Database with `owner` gets the URL every
  container gets today.
- When a definition stops naming a Database, its role can no longer log
  in and its Secret goes, at once; the role and its grants stay while the
  Service or Job exists. When the Service or Job is deleted, its roles
  are deleted with their grants (see "How a deleted Service's or Job's
  role is deleted").
- A Member's roles for `oup pg proxy` (`read`, `write`, `owner`) stay as
  they are. `read` and `write` become memberships in the same two group
  roles.

### 3. The network follows the list

- A Database's pods (its instances and both Poolers) accept connections
  only from the pods of definitions that name it, from the Project's
  database tunnel, and from what runs the Database (CloudNativePG, the
  Poolers to the instances, the metrics scrape). A container that names
  no Database cannot connect to one, with or without a password.
- The operators put a label per named Database on a definition's pods
  and apply one NetworkPolicy per Database that selects on it.
  `project-isolation` (decision 89) lets every pod of the namespace reach
  every other today, and policies only add; so it stops covering the
  Databases' pods, which get their own.
- **As built, the rule is on the other side**: on the egress of the
  customer's containers, not on the ingress of the Database's pods. Their
  egress policy (one per kind, applied by that kind's operator alone)
  leaves the Databases' pods out of "their own namespace", and one policy
  per Database and kind lets in the pods of the definitions that name it,
  chosen by the Service or Job id they carry anyway. The reason is the
  update: `project-isolation` is one object that all four operators
  apply, so changing what it covers would leave a Database's pods with no
  rule or the old one until each operator had its pass; an egress policy
  is one operator's own, written after the Database's policies in the
  same pass, and choosing pods by an id they have needs no rollout. The
  effect is the same for every container that runs a customer's code.
  What the ingress side would also have covered, and this does not: a
  pod in the namespace that is neither a Service's nor a Job's. There is
  one, the database tunnel, which has an egress policy of its own.
- A pod's first second may be refused until the policy knows its address,
  as seen with the key API (decision 168). Clients retry a refused
  connection at start, which a Postgres client pool does.

### 4. A pre-deploy Job runs before a Service's new version starts

The rights are given by the customer's SQL, which needs the owner's
connection and must have run before the new pods ask their first query.
So a deploy gets a step:

- A Service may name one Job of its Project as its **pre-deploy Job**
  (`oup service deploy api … --pre-deploy migrate`, `--no-pre-deploy`).
- On every deploy of that Service (created, changed, or its tag resolved
  again), the platform first makes sure the Service's roles exist in
  their Databases, then starts a run of the pre-deploy Job and waits for
  it. Only when the run has succeeded does the Service roll out. The run
  is the Job as it is defined: its image, command, `secrets`, `variables`
  and `databases`, typically `main:owner`.
- When the run fails or times out, nothing rolls out: the old pods keep
  serving, the Service's state says `pre-deploy failed` with the run's
  id, and `oup service deploy` exits 1 after printing where the run's log
  is. The next deploy tries again.
- A deploy script therefore deploys the Job first (so its image is the
  new one), then the Service with `--pre-deploy`.
- This is also what keeps new code from starting against an old schema,
  for every deploy, which a deploy script orders by hand today.

### 5. Existing Projects

The only installation with Databases in use by customers' containers is
the Incus dev cluster.

- The schema migration gives every existing Service and Job all live
  Databases of its Project with `owner`, oldest first. Each container's
  environment is the same after the update as before. Its pods restart
  once, for the label the network policy selects on.
- A Database from before has no group roles and no `oup_admin`, which
  only a superuser can give it. Neither has a Database restored from
  one: a restore runs no setup SQL and has the roles its source had. A definition can name it with `owner`
  and not with a role of its own. The installation's one Project is
  created again rather than set up by hand (see "How a deleted Service's
  or Job's role is deleted").
- ProjectMatch's install is then narrowed in its own repository: the
  apply worker and the site name no Database; `migrate` names `main` with
  `owner` and grants; the API, the scraper and the daily Jobs name it
  with roles of their own.
- The demo apps' instructions (`examples/README.md`) name their Database
  on the deploy and grant in their own start-up or a migration.

### 6. Build order

The maintainer chose to build the pre-deploy Job first, so the order of
role, SQL and rollout is never wrong once the roles exist.

1. The pre-deploy Job. Built (2026-11-29). "Makes sure the Service's
   roles exist" came after step 2 (decision 186): a role is ready once
   the control plane has asked its Database, Postgres itself as
   `oup_admin` or the Cluster's status for a Database from before it,
   and until then the run does not start, the Service's and the Job's
   objects stay as they are, and a Job starts no run. CloudNativePG's
   status alone does not say it: it keeps a dropped role listed, and
   shows a role with memberships the owner granted as never reconciled.
2. `databases` on Services and Jobs (rows, the migration, the API's
   checks, the sdk, `oup`'s flags, the dashboard's forms); a role and its
   Secret per definition and Database; the three group roles; the
   cleanup function with `oup_cleaner` and `oup_admin`, and the deletion
   of a deleted definition's roles; a
   connection limit on the Poolers; the URLs from the list; the
   NetworkPolicy per Database. From here a container that
   names no Database reaches none.
3. ProjectMatch's install narrowed; the docs and the demo apps. Built
   (2026-11-29): the docs, and the worker demo with a `migrate` Job that
   grants each of its containers' roles its rights. Open: ProjectMatch.

How step 1 is built, where section 4 left it open:

- The deploy sets the Service's pre-deploy state to `pending` in the
  statement that stores the change, and the Services operator leaves the
  Service's own objects as they are while it is `pending`, `running` or
  `failed`: a new Service gets none, a running one keeps its pods. So
  while a run is waited for, or after one failed, nothing else rolls
  that Service either: not a changed Secret, not a new Database.
- A pass of the control plane, every 3 s on one replica, starts the run
  once the Job's CronJob carries the Job's current definition (a deploy
  script deploys the Job right before), then reads its outcome. The run
  is named after the Service's deploy number, so it is started once, and
  an outcome that arrives after a newer deploy changes nothing.
- A run that is gone before it finished (stopped by hand) counts as
  failed. A failed run is not tried again by itself; the next deploy is.
- Every change of the Service is a deploy, a new number of replicas too.
- A Job that a Service names as its pre-deploy Job cannot be deleted
  (409, naming the Services).

## Tried on the dev cluster

On the Incus dev cluster, 2026-11-29, in a scratch Project with one
Database (Postgres 17.11, CloudNativePG 1.31), deleted afterwards. The
four things the design leaned on, and what they changed in it:

1. **The owner granting the group roles: works, after one statement by a
   superuser.** `app` cannot grant `pg_write_all_data` itself ("only
   roles with the ADMIN option"). After
   `GRANT oup_read, oup_write TO app WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`
   it grants and revokes them, and cannot use them itself
   (`SET ROLE oup_write` is refused). A role with `oup_write` changed
   rows, also in a table created after the grant, and could neither
   create nor drop a table. A role granted two tables read neither of the
   others.
   - **Found: a new role cannot connect.** `CONNECT` on the database is
     not `PUBLIC`'s: the database's access list gives it to `app` and to
     `pg_read_all_data` and `pg_write_all_data`. So there is a third
     group role,
     `oup_connect`, which holds `CONNECT` and which the platform puts
     every role of a Service or Job into.
   - **Found: CloudNativePG keeps the owner's grants and removes a
     superuser's.** For a role in `managed.roles` it revokes the
     memberships that are not in the role's `inRoles`, but as `postgres`,
     and since Postgres 16 that takes away only what `postgres` granted.
     `oup_write` granted by `app` stayed over three reconciles;
     `oup_write` granted by `postgres` was gone within minutes. So what
     the platform gives (`oup_connect`) goes into `inRoles`, and what the
     customer gives must be granted as the owner, which is what the
     pre-deploy Job with `owner` does. Grants on tables are not touched
     either way.
2. **Dropping a role that holds grants: not possible as designed.**
   `DROP ROLE` fails while the role has any privilege, on a table or on
   the database, and `managed.roles` with `ensure: absent` reports
   exactly that (`cannotReconcile`) and tries on. `app` may not run
   `DROP OWNED BY` for another role; a superuser may, and the role then
   drops. A role with memberships only drops at once, which is one more
   reason for `oup_connect` in place of a `CONNECT` grant per role.
   What works without a superuser: `login: false` in `managed.roles`
   stopped the role's sign-in through the Pooler and kept its table
   grants. So a role that is no longer named is switched off, and
   dropping one takes the cleanup the next section settles.
3. **The Pooler with roles added later: works.** Two roles created by
   SQL after the Poolers had started signed in through them without a
   reload; a wrong password did not get in. Not measured: the cost in
   server connections. The Poolers set no pool size, so PgBouncer's
   default of 20 per role applies in each of the two Pooler pods, against
   `max_connections` of 100: three busy roles could use it up, where the
   one shared `app` could not. So each Pooler pod opens at most 40
   connections to Postgres (`max_db_connections`), and a client past
   that waits for a free one instead of being refused. Built.
4. **Policies of the Database's own: work.** With `project-isolation`
   no longer selecting the Database's pods (`cnpg.io/cluster` does not
   exist) and one policy for them that admits the Database's own pods,
   `cnpg-system`, pods with the Database's label on 5432 and the tunnel
   on 5432: a pod with the label reached both Poolers; one without
   reached neither Pooler nor the primary; replication kept streaming and
   a write showed on the standby; the tunnel connected; WAL was archived
   (0 failed); the Cluster stayed healthy with 2 of 2 ready and
   CloudNativePG logged no error. The metrics scrape keeps its own
   policy. The Databases operator was stopped for the three minutes of
   this, since it puts `project-isolation` back every 30 s.

### How a deleted Service's or Job's role is deleted

The trials left open who runs SQL as a superuser in a Database (Open
question 37). The maintainer decided (2026-11-29):

- **A role lives as long as its Service or Job.** While the definition
  exists, its role in a Database stays, also after it stopped naming the
  Database: it then cannot log in, and gets its login and its grants
  back when the definition names the Database again. When the Service or
  Job is deleted, its roles are deleted with their grants, so a name is
  never taken over with what an earlier definition was granted.
- **The Databases that exist are not set up by hand.** The one
  installation's Project is created again, so every Database is a new
  one and gets the group roles from the SQL CloudNativePG runs as a
  superuser at creation. `docs/self-hosting.md` gets the statements for
  whoever updates an installation that has Databases.
- **Nothing becomes a superuser.** Deleting a role needs its grants gone
  first, which was tried in two more ways on the dev cluster:
  - *The role cleans up after itself*, signed in with its own password,
    which the control plane holds: `DROP OWNED BY` ran, but took away
    nothing a role had been granted by another ("no privileges could be
    revoked"), and the role still could not be dropped.
  - *A role of the platform's that is a member of the Service's role and
    of the owner*: `DROP OWNED BY svc_api` took away its grants on
    tables, a sequence, a schema, a function and its default privileges
    without a warning; CloudNativePG's `DROP ROLE` then worked, and the
    membership in `oup_write` the owner had granted went with it; another
    Service's role with the same grants and the owner's tables were
    untouched. As a member of the Service's role alone it could not.

That role would be able to do what the owner can, which the maintainer
did not want the control plane to hold. Tried the same day, and chosen:
**the cleanup is a function, and the control plane's role can call it
and do nothing else.**

- `oup_cleaner`, a role that **cannot log in** and has no password, is a
  member of `app` and of every Service's and Job's role in the Database.
  It is the one that has what the cleanup takes, and nobody can connect
  as it.
- `oup.drop_owned(role_name)`, a function owned by `oup_cleaner` that
  runs with its owner's rights (`SECURITY DEFINER`, with a fixed
  `search_path`). It takes a name of the form `svc_…` or `job_…`, refuses
  any other, and runs `DROP OWNED BY` for it. It lives in a schema `oup`
  that belongs to the superuser and on which the Database's owner has no
  right.
- `oup_admin`, the login role the control plane connects as, is a member
  of `oup_connect` and may execute that one function. Nothing else.

In the trial `oup_admin` could not read a table, drop one or become
`oup_cleaner`; the function refused `app` and `oup_write`; called for
`svc_api` it took away all its grants without a warning, after which the
role dropped (the cleaner's membership in it went with it), and another
Service's role was untouched. A Service's role and the owner could not
call the function, and the owner could neither replace nor drop it or its
schema.

So when a Service or Job is deleted, the control plane connects to each
Database it had a role in as `oup_admin`, calls the function for that
role, and the role is then removed from the Cluster (`ensure: absent`).
A delete that cannot reach the Database is tried again by a pass, and
the role cannot log in meanwhile. The schema, the function and the two
roles are made by the SQL that runs at a Database's creation;
`oup_cleaner`'s memberships and `oup_admin`'s login and password are
`managed.roles`' to keep, which was tried too before it was built: the
Cluster made `oup_cleaner` a member of `app` and of a Service's role and
gave `oup_admin` its login, and the function was called as `oup_admin`
over TLS at the primary. The control plane connects there and not to the
Pooler: one statement, and no pool of its own for it.

What that costs: whoever takes over the control plane can take away the
grants of every Service's and Job's role, which fails their queries until
their SQL has run again, and can do nothing to the data. The control
plane opens connections into Projects' Databases, which it never did and
which the Database's NetworkPolicy has to admit. And one more thing of
the platform's sits in every Database, in a schema of its own, which a
customer sees and cannot use.

## Consequences

- Decision 97's delivery is replaced: no container gets a Database it
  does not name, and none gets the owner's password unless its definition
  says `owner`. The URLs' names and the read URL (decision 157) stay.
- A breaking change of the API's behaviour: a Service created without
  `databases` gets none. `oup` and the SDK are released with the control
  plane that has it.
- More to do for the smallest app: name the Database, and either name it
  with `owner` or write one `GRANT` and run it before the first query.
  Getting started says `--database main:owner` first and shows the role
  of its own as the next step.
- The platform does not check grants. A missing one is a failing query,
  and nothing in `oup` or the dashboard shows what a role may do; the
  customer reads it in Postgres.
- A grant to a role that does not exist fails. The role exists once a
  definition names the Database, so SQL that grants to several Services'
  roles needs them all deployed, or a guard. A file that describes a
  whole Project and is applied at once (Open question 35) would create
  every role before any SQL runs.
- A deploy of a Service with a pre-deploy Job takes as long as that run,
  and a deploy can now fail halfway by design. Two deploys of one Service
  at once have to be put in order.
- A role and a Secret per definition and Database for the control plane
  and the operator to create, rotate and remove, and more server
  connections on a Database that many definitions name.
- The control plane connects to customers' Databases, which it never did:
  as `oup_admin`, which can call one function there, to delete a deleted
  Service's or Job's role.
- A Database that a definition names cannot be deleted until the
  definition stops naming it; today deleting one restarts the Services.
- What this does not limit: a role of its own that was granted
  `oup_write` can still change every row. Rights per table are the
  customer's SQL, not something the platform offers a switch for.
