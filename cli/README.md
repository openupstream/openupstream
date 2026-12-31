# cli

`oup` — the openupstream command line tool. Built on `@openupstream/sdk`.

The dashboard shows what is between the two `docs` comments below as its
`/cli` page (`dashboard/src/lib/docs.ts`): paragraphs, one level of list
items, code blocks and inline code only; a test of the dashboard fails on
anything else.

<!-- docs:start -->

```sh
npm i -g @openupstream/cli
oup login
oup project create shop --link
oup pg create main --memory 512 --storage 10
oup service deploy api --image ghcr.io/acme/api:v3 --port 8080
oup job deploy nightly --image ghcr.io/acme/api:v3 --schedule '0 3 * * *' --time-zone Europe/Berlin -- node dist/nightly.js
oup job deploy migrate --image ghcr.io/acme/api:v3 -- npm run migrate && oup job run migrate
printf %s "$STRIPE_KEY" | oup secret set STRIPE_KEY
oup site deploy dist --bucket my-site
oup function deploy router target/wasm32-wasip2/release/router.wasm --origin my-site && oup route add / --function router
```

- `oup login [--api <url>] [--no-browser]`: signs in through madAuth's
  device authorization grant (ARCHITECTURE.md, decision 87). It opens the
  approval page with the code filled in; over SSH, or with `--no-browser`,
  it prints the URL and the code to open on any device. The tokens go to
  `$XDG_CONFIG_HOME/openupstream/credentials.json` (`~/.config/…`, mode
  600); the access token is refreshed when it has less than a minute left,
  by one `oup` process at a time (a lock file next to it).
- `oup logout`: forgets them and ends the CLI's refresh tokens at madAuth.
- `oup project list`: the Projects of your Accounts, with each one's
  Account and id, and which one is linked in this directory.
- `oup project create <name> [--account <name|id>] [--link]`: a new
  Project in your Account; with several Accounts, `--account` says which.
  `--link` also links this directory to it, as `oup link` does.
- `oup link <project>`: the Project the commands below act on, by name
  (or id, when two of your Accounts have one of that name). It writes the
  id to `.openupstream.json` in this directory; commands in it or below
  find it, as git finds `.git`. It holds no secret and may be committed.
  `--project <name|id>`, or `OUP_PROJECT` in CI, names another Project for
  one command.
- `oup member list [--account <name|id>]`: the Members of your Account
  with their roles (decision 138) and grants: an `owner` may do everything, the
  Account's Members included; a `developer` every Project and everything
  in it. With several Accounts, `--account` says which, as for every
  `oup member` command.
- `oup member role <email> owner|developer|none`: gives a Member another
  role, or none, which leaves them only their grants; their Postgres roles
  beyond those are dropped. Owners only; an Account always keeps an owner.
- `oup member grant <email> read|write|owner --database <name> [--project <name|id>]`:
  lets a Member use one Database of the linked Project at that level or
  below (decision 139): they see it and its Project's name and open
  `oup pg proxy`, nothing else of the Project. Run again with another
  level to change it; a lower one drops their Postgres roles above it.
  Owners only. A grant counts only while the Member has no role.
- `oup member revoke <email> --database <name> [--project <name|id>]`:
  takes the grant away, and with it their Postgres roles there.
- `oup member remove <email>`: removes a Member, owners only. Their
  Postgres roles from `oup pg proxy`, and those of their API keys, are
  dropped from the Account's Databases (decision 143). Where they had
  `owner`, every open `oup pg proxy` connection to that Project is closed
  once, so theirs ends too; tools reconnect.
- `oup member invite <email> owner|developer`: invites an address into
  the Account (decision 142), owners only. It gets an e-mail with a link
  to the dashboard that works for 7 days; whoever opens it signed in with
  that address, or signs up with it, also while sign-up is closed, joins
  with the role. Inviting the address again replaces the pending
  invitation. An Account sends at most 20 invitation e-mails a day, an
  address gets at most one an hour. Access to single Databases only is
  invited through the API (`grants`).
- `oup member invitations`: the pending invitations, with who sent them
  and until when. `oup member reinvite <email>` sends one again with a new
  link and 7 new days (the old link stops working); `oup member uninvite
  <email>` revokes it.
- `oup member leave`: leaves the Account; its last owner cannot. `oup
  member` changes need `oup login`: an API key cannot change who is in an
  Account.
- `oup token list [--account <name|id>]`: the Account's tokens (decision
  144), secrets of the Account rather than of a person, for CI, BI tools
  and scripts: each with its role, expiry, last use and grants, never its
  secret. Owners and developers see them.
- `oup token create <name> --expires <days|date> [--developer] [--from <range>]… [--account <name|id>]`:
  a new token that expires after `90d` or on a date, at most a year away.
  `--developer` gives it the developer role (every Project and everything
  in it, never the Account itself); without it, it reaches only what
  `oup token grant` gives. The secret (`oup_tok_…`) is printed alone on
  stdout, only now, so it can go straight to where it is kept, e.g.
  `oup token create ci --developer --expires 90d | gh secret set OUP_API_KEY`.
- `oup token create <name> --github <owner/repo> | --gitlab <group/project> [--branch <name>] [--environment <name>] [--developer] [--from <range>]…`:
  a token for CI without a secret or an expiry (decision 234): the runs of
  that GitHub repository or GitLab.com project, of that branch and
  environment if given, exchange their OIDC ID token for a secret valid
  15 minutes. It prints the token's id, which is not a secret: set it as
  `OUP_ACCOUNT_TOKEN_ID` in the CI job (below). For GitHub, the owner's
  numeric id is looked up and kept, so the name taken over by someone else
  later matches nothing. Without `--branch` or `--environment` every
  workflow of the repository may deploy, `pull_request_target` ones too:
  name one unless that is meant. `oup token trust <name> --github …`
  replaces its rule, and ends secrets exchanged before. It cannot be
  rolled; `oup token delete` stops it.
- `oup token grant <name> read|write|owner --database <name> [--project <name|id>]`
  and `oup token revoke <name> --database <name>`: a token's access to one
  Database of the linked Project, as for a Member, e.g. `read` for a BI
  tool. A grant counts only while the token has no role.
- `oup token role <name> developer|none`: gives a token the developer role
  or takes it; without it, its Postgres roles beyond its grants are
  dropped.
- `oup token roll <name> --expires <days|date>`: a new secret with a new
  expiry, printed like `create`'s; the old one keeps working for 24 hours,
  so CI can be switched over. Its name, rights and Postgres roles stay, so
  a BI tool's saved database login keeps working. It also brings back an
  expired token.
- `oup token from <name> <range>…` or `oup token from <name> anywhere`:
  where the token may be used from (decision 214): CIDR ranges or single
  addresses (`203.0.113.0/24`, `2001:db8::/32`), replacing those it had;
  `anywhere` lifts the limit. A request from elsewhere is refused with
  403, `oup pg proxy` too. `--from` on `create` sets them at once. Most BI
  and CI services publish the addresses they connect from. The owners get
  an e-mail 14 days before a token expires (once per expiry; not for a
  token whose expiry was set less than 14 days ahead).
- `oup token delete <name>`: revokes the token at once and drops its
  Postgres roles. Changing tokens needs an owner with `oup login`; neither
  an API key nor a token can.
- `oup pg create <name> [--memory <MB>] [--storage <GB>] [--site <site>] [--tier production|development] [--postgres-version <major>] [--max-storage <GB> | --no-auto-grow] [--no-wait]`:
  a Database with its primary in the Site (default: the installation's
  default Site, see `oup sites`) and a standby in another one, 256 MB and
  1 GB unless told otherwise. `--postgres-version` picks the server's
  Postgres major, 17, 18 or 19, by default 18 (decision 220). `--tier development` (or `dev`), for tests
  and staging, runs one instance in the Site with no standby and no
  backups, at a lower price: it is down while its Site is, its data is
  lost with its server, and its read URL does not answer (decision 201). Its
  storage grows by half once 90% full (decision 111), without a limit
  unless `--max-storage` sets one; `--no-auto-grow` leaves growing to
  `oup pg resize`. It waits
  until both instances are ready, unless `--no-wait`. A Service or Job
  that names it (`--database <name>`) gets its URL as `DATABASE_URL_<NAME>`.
- `oup pg restore <source> <name> [--time <RFC 3339>] [--memory <MB>] [--storage <GB>] [--site …] [--tier …] [--no-wait]`:
  a new Database `<name>` that starts as a copy of `<source>` at `--time`
  (with its zone, e.g. `2026-11-10T09:30:00Z`), or at the latest point its
  backups reach without it (decision 108). `<source>` keeps running; point
  the application at the new Database (its own `DATABASE_URL_<NAME>`) once
  it looks right. Size and Site default to the source's, the tier to
  production; `--tier development` makes a staging copy of production
  data. A deleted Database
  is restored by its id, which `oup pg delete` prints, within the backup
  retention window, with `--storage`. The time must lie after the source's
  oldest base backup and at least 5 minutes in the past (WAL reaches the
  archive up to that late). The copy runs the major of the backups it
  reads: a time before the source's latest upgrade gives a server on the
  old major (decision 221).
- `oup pg resize <name> [--memory <MB>] [--storage <GB>] [--tier production|development] [--max-storage <GB> | --no-max-storage] [--auto-grow | --no-auto-grow] [--no-wait]`:
  storage only grows, online; more memory is given to the running
  instances without a restart, less memory restarts the two instances
  one after the other, the standby first (queries through the pooler wait
  about 15 seconds). `--tier production` adds a standby in another Site
  and starts backups; `--tier development` removes the standby and stops
  backups, keeping those taken. Waits
  until the Database is ready again, unless `--no-wait`; a change of the
  growth settings alone takes effect at once.
- `oup pg upgrade <name> <major> [--no-wait]`: upgrades the Database's
  Postgres server to a newer major with `pg_upgrade` (decision 221): every
  Database on the server is down for minutes, there is no way back, and
  point-in-time restore to before it comes from the old major's backups
  for 14 days. Waits until the server is ready again and says whether it
  runs the new major (a failed `pg_upgrade` starts it again on the old
  one, its data unchanged); run `ANALYZE` afterwards.
- `oup pg list` (with each Database's tier, Postgres major as `PG 18` and growth: `auto`, `auto ≤ 40 GB` or
  `manual`), `oup pg show <name>` (JSON), `oup pg delete <name>`.
- `oup pg create <name> --server <server> [--no-wait]`: a new Database on
  an existing Postgres server of the Project, sharing its sizes and
  backups, with its own database, roles and Pooler (decision 189). Waits
  until it is set up and ready. Without `--server`, `oup pg create`
  creates a server named after the Database, or `--server-name <name>`;
  a server keeps its name when the Database it was named after is
  deleted. A deleted Database's name is free again on its server once
  its database and roles are gone, a few minutes later.
- `oup pg server list | show <name> | resize <name> … | upgrade <name> <major> | delete <name>`:
  the Project's Postgres servers, the running Postgres that holds its
  Databases and has their sizes, Home site and backups (decision 189). A
  Database comes with a server of its own of the same name; `resize`
  takes the flags of `oup pg resize` and resizes every Database on the
  server; `upgrade` does what `oup pg upgrade` does, without waiting;
  `delete` deletes the server with all its Databases; `restore
  <server> --name <new> [--time <RFC 3339>] [--memory <MB>] [--storage
  <GB>] [--site …] [--tier …]` makes a new server as a copy of it at that time (of its tier unless `--tier`), with
  every Database it held then, named `<name>-<new>`. A Database on a
  server with others is restored this way only.
- `oup pg proxy <name> [--access read|write|owner] [--port <n>]`: the
  Database on this machine while it runs (decision 126). It listens on
  `127.0.0.1:5432`, or `--port`, and prints the URL to give `psql`, a
  database GUI or a migration tool. You log in with a Postgres role of
  your own, created the first time (the first start waits a minute or two
  for it): `--access read`, the default, reads every table; `write` also
  inserts, updates and deletes rows; `owner` acts as the Database's owner,
  the role its owner's connection uses (`oup_owner_<name>`, `app` for a
  Database from before), so migrations work and what they create belongs
  to the owner. `read` and `write` go through the Pooler like a Service;
  `owner` goes to the primary, so migration tools' locks work, with at most
  5 connections at once, which end when the primary restarts. The same role
  and password every time, on any machine. Connections travel through a
  WebSocket on port 443; nothing else needs installing or opening. With
  `OUP_API_KEY` (an API key needs `openupstream:write`), the key or the
  Account token gets roles of its own.
- `oup service deploy <name> --image <ref> [--port <n> | --no-port] [--public | --no-public] [--replicas <n>]
  [--memory <MB>] [--cpu <millicores>] [--cpu-burst 1|2|4] [--rollout overlap|stopFirst]
  [--site <site>] [--registry-user <user> --registry-password-stdin] [--no-wait]
  [--secret <NAME>]… [--env <NAME>=<value>]… [--env-file <path>]…
  [--no-secrets] [--no-env] [--add-secret <NAME>]… [--remove-secret <NAME>]…
  [--set-env <NAME>=<value>]… [--unset-env <NAME>]…
  [--no-command | -- <command> <arg>…]`: brings
  the Service to what the flags say (ARCHITECTURE.md, decision 94). A new
  one needs `--port`, or `--no-port` for a worker that serves no HTTP
  (decision 98), which also removes an existing Service's port; memory, CPU and replicas default to 256 MB, 250
  millicores and 1. `--cpu-burst` is how far it may use idle cores beyond
  its CPU: 1 (never), 2 (the default) or 4 times it. The configured CPU is
  billed per hour at the price of the chosen burst; what it uses beyond
  is not counted (decision 198). `--rollout stopFirst` stops the old
  containers before new ones start, for an app that must never run twice
  at once (seconds of downtime per deploy); `overlap`, the default, starts
  the new one first (decision 161). `--public` gives it a hostname of its own,
  `<name>-<random>` under the customer domain, with every path going to it
  (decision 182), and `oup` prints it; `--no-public` takes it away, and a
  Service made public again gets a new one. A worker cannot be public.
  What follows `--` replaces the image's entrypoint, as for a Job; without
  it the Service keeps its command, and `--no-command` goes back to the
  image's (decision 239).
  When only `--public` or `--no-public` changes, nothing is deployed. An existing one gets what differs, and flags left out
  keep what it has. Either way the tag is resolved again, so every deploy
  runs what the tag points at now, pinned by digest. Then it waits until the
  Service is running (up to 5 minutes), unless `--no-wait`. The registry
  password comes from stdin.
- The environment of a Service or Job (ARCHITECTURE.md, decision 170): its
  containers get the Secrets its deploy names and its Variables, and
  nothing else of the Project's. `--secret NAME` names a Secret, which must
  exist; `--env NAME=value` sets a Variable, a plain setting that everyone
  who may read the Project can see; `--env-file <path>` reads Variables
  from a file with one `NAME=value` per line (empty lines and lines
  starting with `#` are skipped, `export ` in front of a name is dropped,
  a value in a pair of quotes loses them, and `--env` wins over a file).
  These state the whole list: on a Service or Job that exists, the
  `--secret` flags replace the Secrets it named and `--env` with
  `--env-file` its Variables, and `oup` prints each name that goes;
  `--no-secrets` and `--no-env` empty a list. `--add-secret`,
  `--remove-secret`, `--set-env` and `--unset-env` change one entry and
  keep the rest; the two kinds do not go together for one list. Without
  any of them a deploy leaves both lists as they are.
- The Databases a Service or Job reaches (ARCHITECTURE.md, decision 173):
  the ones its deploy names, and no others. `--database main` gives it
  `DATABASE_URL` as a Postgres role of its own, `svc_<name>` or
  `job_<name>`, which can connect and nothing else until the Database's
  owner grants it rights in SQL: `GRANT oup_write_main TO svc_api;` for every
  table, or a grant on single tables. `--database main:owner` gives it the
  owner's connection, for the Job that changes the schema and runs those
  grants. Without `--database` it gets no `DATABASE_URL`. The flags work
  like those for Secrets: `--database` states the whole list and `oup`
  prints what goes, `--no-databases` empties it, `--add-database` and
  `--remove-database` change one entry. The first one named is
  `DATABASE_URL`.
- `oup service deploy <name> … --pre-deploy <job>` names a Job of the
  Project that is run, and waited for, before each rollout of the Service
  (ARCHITECTURE.md, decision 173): a migration, for example. Deploy the
  Job first, so it runs the new image. `oup` then waits for the run and
  for the rollout. When the run fails, nothing is rolled out, the Service
  runs what it ran before, and `oup` exits 1 and says where the run's
  output is; the next deploy runs it again. `--no-pre-deploy` takes it
  off. A deploy without either leaves it as it is.
- `oup service list` (with the URL of a public Service), `oup service show <name>` (JSON, with `privateUrl`,
  where the Project's other Services and its Jobs reach it, `http://<name>:<port>`; the Secrets it
  names, its Variables with their values, and under `overridden` those the
  platform's own variable of that name replaces),
  `oup service delete <name>` (refused while a Route serves it; a public
  Service's own hostname goes with it).
- `oup service logs <name> [--tail <n>] [-f | --follow] [--timestamps]`:
  the last lines (100 by default) of every replica, sorted by time, each
  with the end of its pod's name in brackets, and `previous` for what a
  container wrote before it crashed and restarted; `--tail 0` shows only
  new lines. `-f` goes on with new
  lines as they are written, including from replicas a deploy starts, for
  up to an hour. Nothing is kept (decision 21): what a pod wrote before it
  was replaced is gone.
- `oup job deploy <name> --image <ref> [--schedule <cron> | --no-schedule]
  [--time-zone <IANA name>] [--timeout <seconds>] [--memory <MB>]
  [--cpu <millicores>] [--cpu-burst 1|2|4] [--site <site>] [--registry-user <user>
  --registry-password-stdin] [--no-wait] [--no-command | -- <command>
  <arg>…]`, and the flags for its environment as for a Service: brings the
  Job to what the flags say, as `oup service deploy` does for a Service
  (ARCHITECTURE.md, decision 95). What follows `--` replaces the image's
  entrypoint; without it the Job keeps its command (the image's on
  creation), and `--no-command` goes back to the image's. A flag another
  verb takes is refused, not ignored. A Job with `--schedule` is a Cron job; `--no-schedule` makes it
  run only when started. Memory and CPU default to 256 MB and 250
  millicores, the CPU burst to 2, the timeout to an hour. Then it waits until the Job is ready
  to run (up to 2 minutes), unless `--no-wait`.
- `oup job run <name> [--env NAME=value]… [--no-wait] [-- <arg>…]`: starts a
  One-off job, with the args after `--` instead of the Job's and the
  variables added to its environment (over the Job's own of that name), and waits until it has finished:
  exit 0 when it succeeded, 1 when it failed or timed out, so a CI step
  (a migration) fails with it; a run stopped meanwhile ends the wait at
  once. `--no-wait` prints the run's id and returns.
- `oup job list`, `oup job show <name>` (JSON), `oup job runs <name>` (the
  last day's runs, scheduled and started, newest first), `oup job stop
  <name> <run>` (stops and removes a run), `oup job delete <name>` (and
  its runs).
- `oup job logs <name> [<run>] [--tail <n>] [-f | --follow] [--timestamps]`:
  a run's output, the newest run's without `<run>`; `-f` ends once the run
  has finished. Runs, and so their output, are kept a day.
- `oup function deploy <name> <file.wasm> [--memory <MB>] [--cpu-ms <n>]
  [--timeout-ms <n>] [--concurrency <n>] [--origin <name>]… [--no-origins]`, and the flags for
  its Secrets and Variables as for a Service (no Databases): a Function, a
  Front Function, runs a WebAssembly component of the `wasi:http/proxy`
  world, built for `wasm32-wasip2` from
  Rust, Go (TinyGo), JavaScript, Python or another language, at most 32 MiB.
  `oup` uploads the file (the same bytes are stored once), then creates the
  Function or, if one of that name exists, changes what differs and prints
  each change; the same file and flags change nothing. Each request runs in
  a fresh instance with `--memory` (1 to 512 MB, default 64), a CPU budget
  of `--cpu-ms` (default 50; the milliseconds its code runs, not those it
  waits on the network) and a deadline of `--timeout-ms` (at most 60000,
  default 30000). At most `--concurrency` of its requests (1 to 100,
  default 10) run at once in each Site; one more is answered `429 Too Many
  Requests` with `Retry-After: 1` at once, without running and without
  being billed, and `oup function logs` shows it. `--origin` names a Bucket or a Service (one with a port)
  of the Project, which it reaches at `http://<name>/`; the flags state the
  whole list, `--no-origins` empties it, and flags left out keep what the
  Function has. The runner has it within a minute; `oup route add <address>
  --function <name>` serves it.
- `oup function list` (a line each: memory, CPU budget, timeout,
  concurrency, component, origins), `oup function show <name>` (JSON, with its
  component's digest and size, limits, origins, Secrets and Variables),
  `oup function delete <name>` (refused while a Route goes to it).
- `oup function logs <name> [--tail <n>] [-f | --follow] [--timestamps]`:
  a line per request, with the HTTP status the client got, its outcome
  (`done`, `failed: …`, `timed out`), its wall time and its CPU time, then each line the request wrote on
  stdout or stderr (the first 64 KiB of each), a request refused without
  running (past its concurrency, or the runner full), and a component that does
  not load; the last 100 by default, with `-f` new ones for up to an hour.
  Nothing is kept beyond what the runner's log still holds.
- `oup secret list` (names, each with the Services and Jobs that name it,
  or `unused`), `oup secret set <NAME>`, `oup secret
  delete <NAME>` (refused while a Service or Job names it). The value comes from stdin, never from an argument, which
  shells keep in their history: piped (one trailing line break is dropped,
  as `echo` adds it) or typed at the prompt, which does not echo it. The
  Services that name it restart with the new value; one that nothing
  names reaches no container.
- `oup key list`, `oup key create <name>`, `oup key show <name>`: a
  Project's Keys (encryption keys that stay in the platform; nothing
  prints or takes key material). `oup key rotate <name>` adds a version
  that encrypting uses from then on; what older versions encrypted still
  decrypts. `oup key delete <name>` does not erase anything at once: the
  Key is pending deletion for 7 days, refuses every call, and `oup key
  restore <name>` brings it back; after that it is erased and what it
  encrypted is unreadable for good.
- `oup key grant <name> --service <service> --access encrypt` (or `--job
  <job>`; `decrypt`, `both`) lets that Service's or Job's containers use
  the Key: they call the address in `OUP_KEYS_URL` with the token in the
  file `OUP_KEYS_TOKEN_FILE` names (`POST /v1/keys/<name>/encrypt` with
  `{"plaintext": "<base64>", "context": {…}}`, `…/decrypt` with
  `{"ciphertext": "…", "context": {…}}`). `encrypt` does not include
  `decrypt`, nor the reverse, so the Service that stores a password need
  not be able to read it back. A Service's first grant restarts it once.
  `oup key revoke <name> --service <service>` takes the grant away; `oup
  key show <name>` lists them. People cannot encrypt or decrypt.
- `oup key log <name> [--limit <n>] [--json]`: who encrypted and decrypted
  with the Key, newest first: when, which Service or Job, the outcome, the
  Key's version and the context, one line for the equal calls of a minute
  with their number. Kept 30 days; values are never recorded.
  In Node, `@openupstream/sdk/keys` makes the calls: `const result = await
  keys().encrypt('site-passwords', password, { user: id })`.
- `oup bucket list`, `oup bucket create <name>`, `oup bucket show <name>`
  (S3 endpoint, region and access key id), `oup bucket delete <name>` (and
  every object in it; refused while a Route serves it). A Bucket's name is
  part of its hostname, so no other Bucket of anyone has it.
- `oup bucket show-access-key <name>` prints the Bucket's access key id
  and its secret access key: the only command that prints a secret.
- `oup bucket export-env <name> [--file <path>]` writes what an S3 client
  reads into an env file, `.env` by default, without showing the secret:
  `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`,
  `AWS_DEFAULT_REGION`, `AWS_ENDPOINT_URL_S3` and `BUCKET_NAME`. Lines that
  set them already are replaced and the rest of the file stays; a new file
  can be read by you alone. Keep it out of git. A file holds one Bucket's
  variables: for a second Bucket, name another file with `--file`. Recent AWS SDKs read all
  but `BUCKET_NAME` by themselves; the AWS CLI also needs
  `aws configure set default.s3.addressing_style virtual`, since a Bucket
  is reached at its own hostname only.
- `oup domain list`, `oup domain add <hostname>`, `oup domain verify
  <hostname>`, `oup domain point <hostname>`, `oup domain delete
  <hostname>` (and its Routes). Every
  Project has its default Domain. `add` claims a hostname of your own and
  prints the two DNS records to publish: a TXT record that proves it is
  yours, and a CNAME that brings its traffic here. `verify` looks the TXT
  record up now. Publish the CNAME before the first Route: the Domain's
  certificate is requested then, and a failed attempt is tried again only
  after an hour. In a DNS zone of the Project neither record is needed:
  `add` says what the Domain waits for, and where other records answer for
  the name, `point` replaces its A, AAAA and CNAME records with one that
  points here. All but `delete` also say when CAA records of that zone keep
  Let's Encrypt from issuing the Domain's certificate.
- `oup dns list`, `oup dns add <domain>`, `oup dns show <domain>`,
  `oup dns verify <domain>`, `oup dns delete <domain> [--confirm <domain>]`.
  The domains whose DNS records, all of them, the Project keeps here. `add`
  changes nothing for the domain and prints how to prove that it is yours:
  a TXT record at its present DNS provider or, for a domain nothing uses
  yet, nameservers to set. `show` says how far the domain is and what is
  left to do at the registrar. Deleting a verified domain asks for its name
  again with `--confirm`, since every answer for it stops while its
  nameservers are ours.
- `oup dns record list <domain>`, `oup dns record add <name> <type> <value>
  [--ttl <seconds>]`, `oup dns record set <name> <type> <value>`,
  `oup dns record delete <name> <type> [<value>]`. A record is written as
  `dig` prints it, with its name in full:
  `oup dns record add www.example.com A 203.0.113.7`,
  `oup dns record add example.com MX 10 mail.example.com`. It goes to the
  Project's closest domain; `--domain <domain>` names another. Only what
  your shell would take apart or change needs quotes: a TXT value with
  spaces, a name with `*`. A long text that `dig` prints as several quoted
  strings goes in single quotes as it is. `set` replaces the one record of that name and
  type, and keeps its TTL without `--ttl`; `delete` needs the value where
  there are several. The type `PLATFORM`, without a value, points the name
  at the platform, `example.com` itself included. A TTL is 60 to 604800
  seconds, 300 without `--ttl`.
- `oup dns import <domain> <file>` adds the records of a zone file (BIND
  format, as most DNS providers export it) and says which lines it left
  out; a file with a mistake adds nothing. `oup dns export <domain>` prints
  one.
- `oup dns dnssec on|off|show <domain>` signs the domain once it uses our
  nameservers, and prints the DS record for the registrar with the time
  from which to enter it. `off` is refused while the registrar has that
  record, and until resolvers have forgotten it.
- `oup mail domain list`, `oup mail domain add <domain> [--bounce <label>]`,
  `oup mail domain show <domain>`, `oup mail domain verify <domain>`,
  `oup mail domain delete <domain>`. The domains the Project sends e-mail
  from. `add` prints the DNS records
  to publish: two DKIM CNAMEs, which are required and prove the domain is
  yours, and two recommended ones. The platform looks for them by itself;
  `verify` looks now and ends with an error while the domain is not
  verified. A verified domain whose DKIM records disappear stays verified
  for 72 hours.
- `oup mail send --from <address> --to <address> --subject <text> --text
  <text>` (or `--text-file <path>`; `--html-file <path>` instead of or
  beside it; `--cc`, `--bcc`, `--reply-to` and `--attach <path>`, which may
  be repeated like `--to`). Sends one Message from any address at a verified
  Mail domain of the Project, to at most 50 recipients and with at most
  10 MB, where an attachment is a third larger than its file. An address is
  `ada@example.com` or `"Ada Lovelace <ada@example.com>"`. It prints the
  Message's id once it is queued, and names recipients it is not sent to
  because they are on the Suppression list.
- `oup mail status`. Whether the Project's Account may send, how many of the
  recipients of its send limit are used in the last 24 hours, and why it is
  paused if it is (decision 266).
- `oup mail log [--limit <n>] [--message <id>] [--recipient <address>]
  [--type accepted|delivered|deferred|bounced|complained]`. What happened to
  the Project's Messages in the last 30 days, newest first: when, what, to
  whom, the Message and what the recipient's server answered. 100 events
  unless `--limit` says otherwise, 1000 at most.
- `oup mail suppression list`, `oup mail suppression remove <address>`. The
  addresses nothing is sent to any more, because they do not exist or their
  owner reported a Message as spam; `remove` sends to one again.
- `oup mail webhook show`, `oup mail webhook set <https url>`, `oup mail
  webhook rotate`, `oup mail webhook delete`. The address of your app each
  of these events is sent to, signed as Standard Webhooks has it
  (standardwebhooks.com lists libraries that check it). `set` prints the secret of a new webhook and `rotate` a new secret, this
  once; the old one keeps signing beside it for 24 hours. `show` says
  whether calls arrive.
- `oup mail grant <domain> --service <service>` (or `--job <job>`), `oup
  mail revoke <domain> --service <service>`. Lets the containers of a
  Service or Job send from the Mail domain with `@openupstream/sdk/mail`,
  without a secret; without a grant they cannot. The first grant on any
  Mail domain restarts the Service once.
- `oup route list`, `oup route add <address> --bucket <name> [--spa]`,
  `oup route add <address> --service <name>`, `oup route add <address>
  --function <name>`, `oup route delete <address>`.
  A Route sends everything below a path of a Domain to a Bucket, to a
  Service that has a port or to a Function. The address is the hostname with the path, as in
  `www.example.com/docs` (`www.example.com` alone is its `/`), or the path
  alone, as in `/docs`, on the Project's default Domain. A Bucket gets the
  path without the prefix, and with `--spa` a path without an object
  serves `index.html`; a Service and a Function get the path as it came. Deleting a Route
  leaves what it went to.
- `oup usage [--instances] [--json]`: what the Project's Resources use
  now of what they were given: CPU (the last two minutes' average), memory
  and storage per Postgres server, Service, Job and Bucket, and below each
  Postgres server its Databases with their own size, its WAL (Postgres's
  write-ahead log) and the rest of its storage (Postgres's own databases,
  temporary files, the filesystem). `--instances` adds
  every running copy below its Resource, with its Site, its state and its
  restarts; `--json` prints what the API answers. This is the use right
  now, not what is billed. Functions follow in a table of their own with
  their requests and CPU time over the last hour (decision 218).
- `oup alerts [--json]`: the Project's customer alerts firing now: what
  only you can fix on its Resources (a Service or a Job run out of memory,
  a Service near its memory or restarting, a Postgres server whose storage
  will not grow), each with the Resource, since when, what happened and
  what to change. An out-of-memory alert stays until the Service or Job
  changes; nothing is mailed; the dashboard's Project page shows the same
  under "Alerts".
- `oup events [--service <name> | --job <name>] [--limit <n>] [--json]`:
  what happened to the Project's Services and Jobs in the last 30 days,
  newest first (100 unless `--limit`, at most 500): each replica or run
  that stopped for its memory, crashed, exited (a Service's process) or
  was evicted, with the time, the instance, what happened and
  Kubernetes' message. Kept after the alert clears and after the
  Resource is deleted.
- `oup sites`: the compute Sites, where Databases, Services and Jobs run:
  each Site's id (what `--site` takes), `default` for the one used when
  `--site` is left out, and its name, as the installation's admins set it.
  Which Sites exist is the installation's (ADR-0007).
- `oup site deploy <dir> --bucket <name> [--keep] [--force]`: makes the
  Bucket mirror the directory (decision 88): changed files only, `index.html`
  files last, then deletes what the directory no longer has, unless
  `--keep`. `--force` uploads every file, which also rewrites the headers
  of objects another S3 client uploaded. Cache
  headers come from the name: hashed assets a year and immutable,
  `index.html` `no-cache`, the rest five minutes.

In CI, best set `OUP_ACCOUNT_TOKEN_ID` to a token for CI (`oup token
create --github …`): `oup` then exchanges the run's ID token for a secret
on every command, and nothing secret is stored. On GitHub Actions the job
needs `permissions: id-token: write`; elsewhere put an ID token whose
audience is the API's origin (`https://console.openupstream.com`) into
`OUP_ID_TOKEN`, in GitLab CI with
`id_tokens: { OUP_ID_TOKEN: { aud: https://console.openupstream.com } }`.
Each command exchanges anew, and its secret works 15 minutes: a single
command that runs longer, such as `oup pg proxy` or `oup logs -f`, loses
access then. Otherwise set `OUP_API_KEY` instead of signing in: to an Account token's
secret (`oup token create --expires`), which belongs to the Account and
keeps working when the person who made it leaves, or to a madAuth API key
of your own; it wins over `OUP_ACCOUNT_TOKEN_ID`.
`OUP_API_URL` names another API than `https://console.openupstream.com/api`.

<!-- docs:end -->

`src/oidc.ts` is the device grant and refresh, `src/session.ts` the token
for each call, `src/ci-token.ts` the exchange of a CI run's ID token, `src/proxy.ts` the database proxy, `src/deploy.ts` the site deploy (`planDeploy` is pure),
`src/project.ts` the linked Project, `src/services.ts` the Service deploy
(`planServiceDeploy` is pure), `src/functions.ts` the Function deploy
(`planFunctionDeploy` is pure), `src/jobs.ts` the Job deploy and runs
(`planJobDeploy` is pure), `src/wait.ts` the polling both wait with and
`src/stdin.ts` reading secret values.

## Releasing

Raise `version` in `package.json` and `CLI_VERSION` in `src/version.ts`
(a test checks they match). When the CLI needs a newer SDK, raise the
range of `@openupstream/sdk` and release the SDK first (sdk/README.md).
Merge, then tag that commit `cli-v<version>` and push the tag; only admins
may. The workflow `.github/workflows/cli-release.yml` then, at once and
without an approval, checks that the tag names the version and that the SDK it needs is
on npm (waiting up to five minutes for its file, which npm serves a little
after it lists a new version), builds, tests, installs the packed CLI and runs `oup version`, and
publishes with npm trusted publishing and provenance (ARCHITECTURE.md,
decision 80). A security update of a runtime dependency is released by
itself (decision 238).
