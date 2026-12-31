# Architecture

This document records the v1 design and the decisions behind it. It is the
source of truth until code exists that contradicts it; when that happens, fix
the document in the same change. Domain terms (Account, Project, Site, …) are
defined in [GLOSSARY.md](GLOSSARY.md).

## Goals

- EU hosting with a real geo-redundancy story: customer data stays in the EU,
  and the loss of any one Site, or of any one hosting provider, does not stop
  the platform. Today all three Sites are in Germany.
- Utility pricing: customers pay for what they configure, for as long as
  it exists or runs, per CPU-hour and per GB-hour, not per plan. CPU and
  memory are billed as configured, not as used (decision 195): what is
  reserved for a customer is what they pay for.
- Open source: this repository is the product. Dependencies may be proprietary
  or source-available as long as they are free to use for running a hosted
  service.
- Operable by one person. Every component that can be borrowed from a mature
  project is borrowed; custom code is limited to the control plane and thin
  operators.

## Non-goals (v1)

- Scale-to-zero databases. Postgres is always on with a 256 MB floor; idle
  Databases pay a small memory charge instead of eating a 5–15 s cold start.
- Synchronous multi-site writes (RPO 0). Replication is asynchronous; RPO is
  seconds, RTO is the failover time of CloudNativePG (measured: writes back
  88 s after a whole Site went dark, see Postgres).
- Queues, receiving mail, CDN, log analytics. See `docs/scope.md`.
- Own hardware. Everything runs on rented servers (netcup, IP-Projects, Hetzner).
- Building images on the platform. Customers bring a built image, or build
  it in their own CI with our GitHub Action (decision 229).

## Components

```
                         ┌──────────────────────────────────────────┐
  customer ──HTTPS──▶    │ Traefik (ingress)  ◀── routing table     │
                         │   /api/* ──▶ Service (gVisor)            │
                         │   /*     ──▶ Garage bucket (static site) │
                         │   /x/*   ──▶ Function (shared runner)    │
                         └──────────────────────────────────────────┘
                                          │
            ┌─────────────────────────────┼──────────────────────────┐
            ▼                             ▼                          ▼
   CloudNativePG Cluster          Garage (S3), rf=3          control plane
   per Database, primary in       one zone per Site          API + operators
   Home site, standby in the      public buckets = sites     usage events, Holds
   other compute Site, PgBouncer                             ▲ internal API
   backups → Hetzner Object Storage NBG1 (a location         billing service (private):
   that runs no Database)                                    Mollie, lexoffice
```

## Sites and failure handling

One k3s cluster spans three Sites, each at a different provider
([ADR-0002](docs/adr/0002-three-sites.md)):

| Site | Provider, location | Runs | Role |
| --- | --- | --- | --- |
| `site-1` | netcup, Nuremberg | k3s server (etcd), Databases, Services, Traefik, Garage zone | compute Site, default Home site |
| `site-2` | IP-Projects, Frankfurt | k3s server (etcd), Databases, Services, Traefik, Garage zone | compute Site |
| `site-3` | Hetzner Cloud, Falkenstein | k3s server (etcd), Garage zone, one of the three Lokis (decision 106); no Databases or Services | third vote for etcd, third copy for Garage and for the platform's logs |

Production starts on three VPSs
([ADR-0028](docs/adr/0028-first-production-servers.md), decision 272), not
ordered yet. The round-trip time between the compute Sites is not measured:
the node setup prints it, and above 10 ms the places are to be reconsidered
(ADR-0002 rejected 25 ms). etcd heartbeat and
election timeouts are set from the measured round-trip time, not left at the
defaults.

The table is production; nothing in the code names a Site (decision 150,
[ADR-0007](docs/adr/0007-sites-from-node-labels.md)). A Site is what its
nodes' `topology.kubernetes.io/zone` label says; the nodes of a compute
Site carry `openupstream.io/compute-site=true`, those of one compute Site
`openupstream.io/default-site=true` (the default Home site). Every other
Site's nodes carry the taint `openupstream.io/quorum-only`. A node gets
them when it joins, from its node setup, and nothing else writes them; the
install only checks them and refuses a `multi-node` cluster with fewer than
two compute Sites or three Sites in all. While it runs, the control plane
checks the same rules on the node list it reads (decision 153,
[ADR-0008](docs/adr/0008-site-checks-in-the-control-plane.md)): an alert
per rule fires on its metric, and the dashboard's "Sites & nodes" page
shows madAuth's admins every node and what needs fixing, with the `kubectl`
command, and below that how full the nodes are and who fills them
(`GET /v1/admin/capacity`, decision 183): each node's CPU and memory as
allocatable, requested by its pods and used by the whole machine, what is
free to request, the largest new Database that fits now, and every
customer Project (with its Account) and every namespace of the platform
with what its pods request and use. Beyond that any number of Sites works. The control plane lists the
compute Sites at `GET /v1/sites`, and the dashboard and `oup sites` show
them with their description: what people call the Site (e.g. `Falkenstein
(Hetzner)`), which the installation's admins set on the "Sites & nodes"
page and the control plane keeps in its Postgres (decision 155,
[ADR-0009](docs/adr/0009-site-names-in-the-control-plane.md)). A Site's id
is permanent, so self-hosted installations default to neutral ids
(`site-1`, …) and leave the place to the description. With more than two
compute Sites, a Database still runs two instances (primary and one standby
in another compute Site) and what runs twice still runs twice, in two
different compute Sites; Garage and Loki keep three copies in three Sites.

When any one Site fails, or its whole provider does:

- etcd keeps quorum (2 of 3), so the Kubernetes API and every operator keep
  working.
- Kubernetes marks the Site's node NotReady after 20 s
  (`node-monitor-grace-period`, default 50 s) and replaces its pods 30 s later
  (default not-ready and unreachable tolerations, default 300 s). CoreDNS and
  the CloudNativePG operator run twice, in two compute Sites; with one
  replica each, DNS and failover waited for the eviction (#46).
- CloudNativePG promotes the standby of every Database whose primary was in
  the failed Site. Writes continue after the failover; up to a few seconds of
  writes can be lost (async replication).
- Garage keeps read and write quorum (2 of 3 copies).
- Services from the failed compute Site are rescheduled into the other one.
  Each compute Site keeps enough free capacity to run every Service of the
  other.
- The DNS health checks drop the failed Site from the ingress records (see
  Ingress and failover).

Customer data location: Databases are in Nuremberg and Frankfurt, Bucket
contents in all three Sites, backups in Hetzner's Nuremberg location (Open
question 55). All in Germany.

### Dev clusters

Two layouts run the same manifests (decision 112,
[ADR-0004](docs/adr/0004-single-node-dev-cluster.md)). `multi-node` is one
node per Site, as above: production, the Hetzner dev cluster
(`infra/dev-cluster-hetzner`, decision 52), and the Incus dev cluster,
three VMs on one machine at home that stays installed
(`infra/dev-cluster-incus`, decision 137). `single-node` is one node
standing in for every Site, for development only: it is the compute and
default Site (`SITE`, `hetzner-fsn1` unless set), and everything above that
needs a second Site is left out.
Garage and Loki keep one copy, a Database runs one instance and one
PgBouncer on k3s's local-path storage instead of TopoLVM (decision 109),
the platform's own components run once, and losing the node loses
everything but the backups. `infra/dev-cluster` installs onto either
(`install-multi-node.sh`, `install-single-node.sh`), records the layout in
the ConfigMap `openupstream-system/cluster-layout`, and refuses a cluster
whose nodes do not match it.

### Node network and admin access

- There is no private network across providers. Nodes talk over their public
  IPs with flannel's `wireguard-native` backend (MTU 1420), so all pod traffic
  between Sites is encrypted. NetworkPolicy is enforced by k3s's built-in
  controller.
- A host firewall on every node (`infra/node/firewall.sh`, decision 271)
  allows SSH, 80/443 and ICMP from the internet, and everything else
  (WireGuard, k3s API 6443, etcd 2379–2380, kubelet 10250) only from the
  other nodes' public IPs. It is an nftables table of our own beside
  k3s's rules, loaded before the network at boot. What k3s, flannel or an
  agent rewrites to a pod (Traefik's 80 and 443, Mail's 25) is forwarded
  and does not pass it.
  These control-plane connections are TLS (k3s, etcd) or Garage's own
  encrypted RPC; flannel's WireGuard carries pod traffic only. Pod traffic
  leaves with its node's address, so this firewall admits a pod's
  connection to another node's ports too; the customer pods' egress policy
  keeps them out instead (decision 105). It knows only the addresses a Node
  reports, so every public address a node has (an additional or failover
  IP, IPv6) must be given to k3s (`--node-ip`, `--node-external-ip`).
- gVisor (`runsc`) is added to k3s's containerd config template and
  exposed as the `gvisor` RuntimeClass; k3s does not detect it on its own.
  `infra/gvisor/install.sh` installs a pinned release, checked against the
  SHA-512 recorded in the script, on each compute node before k3s first
  starts, and writes the template (`config-v3.toml.tmpl`, extending k3s's
  base) that adds the handler `runsc` (#90). The compute nodes carry the
  label `openupstream.io/gvisor=true`, and the RuntimeClass schedules only
  there; the third Site has no gVisor. Its `overhead` reserves 64 Mi and
  10m CPU per pod for gVisor itself (50-60 MB measured), not billed.
  Tested on the dev cluster (2026-10-31): pods run under `runsc`
  (`dmesg` shows gVisor), installed on fresh Ubuntu 24.04 nodes.
- Admin access is SSH with a key; passwords are off
  (`infra/node/sshd.sh`). The Kubernetes API is closed from outside and
  reached through an SSH tunnel to a node, Grafana through `kubectl
  port-forward` over it (decision 271).

### Ingress and failover

- Traefik serves traffic in both compute Sites at the same time
  (active-active). Either one routes to Services and Buckets in either Site.
  It is our own pinned Helm release (`infra/ingress`, #72): a DaemonSet on
  the compute nodes that takes their ports 80 and 443 as hostPorts, as the
  chart's non-root user; no load balancer in front (#73).
- A Site that goes dark stays in a Service's endpoints until Kubernetes
  marks its node NotReady. So that the other Site's Traefik does not wait
  for it, routes give up connecting after 1 s and retry on another pod;
  only requests that never reached a backend are retried. Measured on the
  dev cluster (2026-10-19): without this, 2 of 4 API requests through the
  healthy Site failed while the other went dark; with it, none of 97.
  Only GET and HEAD are retried; Traefik would also resend a request the
  dead pod had received, which must not happen to a POST.
- `ingress.<customer domain>` has A and AAAA records for both compute Sites,
  TTL 60 s. Custom domains CNAME to it. An apex domain cannot be a CNAME, and
  A/AAAA records copied into the customer's zone would never drop a failed
  Site, so apex domains need CNAME flattening (ALIAS/ANAME) at the customer's
  DNS provider, or a `www` Domain with the apex redirecting to it. Decided,
  not built yet (decision 246): a domain whose DNS zone the platform hosts
  gets its apex answered with these records, health checks included (see
  Routing and domains).
- bunny.net DNS health-checks both Sites over HTTP every 30 s from three
  regions and drops a failed Site's records. The checks run outside our
  Sites and do not depend on any hosting provider's API. They only ask port
  80 and count any answer below 500 as healthy, Traefik's HTTPS redirect
  included; their path cannot be configured. Measured: a powered-off Site
  was gone from bunny.net's answers within 35–45 s.
- What clients see when a compute Site fails: if the Site refuses
  connections, clients move to the other address within milliseconds. If it
  goes dark, Safari, iOS and Node move within about 2 s; Chrome and Firefox
  users whose first address was the dead one wait until the record is
  dropped and their DNS cache expires, about 2–3 minutes at worst. A Site
  that accepts connections but is broken is covered only by the health
  check (about 1–2.5 minutes). Plain Java `HttpClient` does not fail over
  until DNS changes. A front with an address that outlives a Site is the
  preferred way to shorten this after v1 (open question 2).

### Updates and node maintenance

How a new version reaches a running installation without customers
noticing (decisions 160–163):

- openupstream's own components (control plane, operators, dashboard,
  billing service) are images: an update is a new digest, which Kubernetes
  rolls out one pod at a time. The control plane, dashboard and madAuth run
  two replicas, so one serves while the other is replaced. Old and new
  versions run side by side during the rollout, against the same Database,
  so a release's migrations must work with the release before it: expand
  first, contract in a later release, e.g. add a column now and drop the
  old one only once no running version reads it (decision 163).
- Components from elsewhere (CloudNativePG, Traefik, Garage, cert-manager,
  TopoLVM, the monitoring charts) are pinned and upgraded with their
  manifests or charts, also one pod at a time. A new Postgres minor image
  restarts each Database, standby first, then the primary in place
  (decision 110), while the restart guard holds the clients' connections
  (decision 156).
- Nodes are updated in place (k3s, the operating system, gVisor), never
  reinstalled, one at a time: out of DNS (`dns.sh` with `DNS_WITHOUT`,
  decision 231), primaries switched over with their Pooler paused (before
  the cordon, which makes CloudNativePG switch over by itself, without
  the pause), cordoned, single-replica Services
  restarted elsewhere first, running Job runs waited for, drained,
  updated, back, then primaries and pods moved back to their Sites
  (`docs/runbooks/node-maintenance.md`; first run 2026-11-28 on the Incus
  dev cluster, without the update itself: no failed API call or write
  during the drain). Each Site has one node, so that is a planned Site
  outage: what the failover test proves, with the moves made before
  instead of after.
- PodDisruptionBudgets (decision 160) keep a drain from stopping two pods
  of one group at once: it waits until the first one's replacement is
  ready.
- A replica of the control plane, the dashboard or madAuth that stops
  keeps accepting connections for 5 s, as a Service's does (a `preStop`
  sleep, decision 146), so its callers have stopped choosing it before it
  closes its ports; the control plane then finishes the requests under way
  (`control-plane/src/drain.ts`).
- What still means downtime: a Postgres major upgrade, minutes at a time
  the customer picks (decision 162); a Service set to stop first, seconds
  per deploy (decision 161); every k3s restart on a single-node
  installation.

## Control plane (`control-plane/`)

Node.js/TypeScript API. Owns the data model: Accounts, Members, Projects,
Databases, Buckets, Services, jobs, the routing table, Secrets, API keys and
usage events. Provisioning is done by writing Kubernetes objects
(CloudNativePG `Cluster`, Traefik `IngressRoute`, Deployments, CronJobs, Jobs)
and letting the operators and controllers reconcile. State lives in its own
Database on the cluster, provisioned the same way as a customer's: it belongs
to a fixed platform Account and Project (`PLATFORM` in
`sdk/src/internal.ts`). The bootstrap creates that Database once; the
control plane seeds the platform rows at startup, and from then on the
operator reconciles it like any other (#56). Where a billing service runs
(`BILLING_CALLERS` set), it also seeds the billing service's Database, which
has no bootstrap: the operator creates it from the row (#79). The
installation's admins (madAuth's role `admin`) are never Members of the
platform Account, and no customer route serves its Project; they see it
read-only on the dashboard's "Platform" page (`/platform`), from `GET
/v1/admin/platform`: each of its Databases with its state, whether it
failed over (its primary outside its Home site) and the Site of its
primary and standby, and the control plane's, madAuth's and the
dashboard's Deployments with their available replicas and the Site of
each pod, read live from Kubernetes on every request (#164).

It runs as two replicas, in two compute Sites, in the platform Project's
namespace, next to its Database, whose connection Secret CloudNativePG
creates there (`control-plane/deploy/`). At startup it applies pending
migrations; node-pg-migrate's lock lets only one replica do so (#57). Its
background passes (cleanup, Secrets, role readiness, database setup and the
others) run in both replicas, and a Postgres session advisory lock lets one
pass of each kind run at a time. Each loop holds its lock on a connection of
its own, never on one of the pool that the passes and the API share, and a
request or pass waits at most 10 s for one of that pool's connections, then
fails (#191). It serves two ports: the public API on 8080, and on 8081 an
internal API for the operators and the billing service that ingress never
routes. The internal API accepts a request only with a ServiceAccount token
issued for the audience `openupstream-control-plane`, checked with a
TokenReview, from a ServiceAccount listed for that route (#53).
`GET /internal/v1/databases`
lists every Database with its Project, for the operators
(`ALLOWED_CALLERS`). The DNS operator alone also reports back: what became
of each DNS zone and record at the provider (`DNS_CALLERS`, decision 256). `GET /internal/v1/accounts/{id}` returns an Account
with its Holds and Members, and `PUT` and `DELETE
/internal/v1/accounts/{id}/holds/{reason}` place and lift a Hold, for the
billing service (`BILLING_CALLERS`, none by default; #78).

The schema is plain SQL migrations in `control-plane/migrations`, applied with
node-pg-migrate; queries go through `pg` (node-postgres). The schema enforces
the data model's invariants itself: a hostname is routed for at most one
Domain, Routes only target Resources of their Domain's Project, deleting a
Project cascades to everything in it, an Account with Projects cannot be
deleted, an Account with a Hold creates no Resource, and usage events are
append-only. Its tests run against a real
Postgres in Docker. The API types are in `sdk/src/model.ts`.

The dashboard (`dashboard/`) is a Next.js app on the same API, built as
static files (#116): every page renders in the browser, which calls the API
itself through `@openupstream/sdk`, under `/api` of its own host (#120). It signs Members in and up with
madAuth's dialog (`@madauth/web`, with the sign-in methods of #222), lets
each user manage their sign-in methods and second factors and madAuth's
admins its sign-in providers in madAuth's own dialogs, lets a person delete
their login (`/delete-login`, #226) and links the website's privacy notice
and Impressum on every page (`GET /v1/legal`, #226), shows the approval
dialog of `oup login` when opened with `?madauth_device=<code>`, creates an
Account on the first visit (#62) and lists, creates and deletes Projects.
A Project's page lists, creates, resizes and deletes its Databases, deploys,
changes, redeploys and deletes its Services (from public images, #127),
creates and deletes its Buckets (without showing their keys, #128), claims,
verifies and deletes custom domains, adds and deletes the Routes of every
Domain, deploys, changes, redeploys, starts and deletes its Jobs and lists
their runs, lists and deletes its Secrets, whose values are set with `oup`
only (#129), shows what every Resource uses now, with its instances
(#124), and follows the output of a Service or of a run as it is written
(#131). A Member without a role in the Account sees its Projects without
create or delete, and a Project's page with only the Databases their
grants name, each with its level and the `oup pg proxy` command (#139).
`/cli` explains `oup` to anyone, signed in or not,
in the words of `cli/README.md` and with the installation's own API address
in the sign-in command (#125). One build serves every installation.

Sign-in for Members and API keys for `oup` and the SDK come from
[madAuth](https://madauth.com), self-hosted on the cluster as its published
image (`ghcr.io/inouiw/madauth-server`, pinned by digest) with its users in
a second Database of the platform Project, two replicas, one per compute
Site (`infra/madauth`, #63). madAuth only calls https or localhost URLs, so
a sidecar from the control plane's image, in the same pod, serves it the API
key scopes and receives its webhooks (e-mails to send, events) on
127.0.0.1, and passes madAuth's deleted users and revoked API keys on to
the control plane's internal API (#143). It sends madAuth's e-mails through Amazon SES in an EU region
(#66) with a key that may only send as `no-reply@openupstream.com`; with
`MAIL=log` it writes them to its log instead. madAuth is served at
`https://console.openupstream.com/auth/*` and the API at
`https://console.openupstream.com/api/*` (`infra/ingress/platform-routes.yaml`,
#67, #120, #123), with a per-IP rate limit in front of each; Traefik strips
`/api`, so the control plane's routes start at `/v1`. Every other path of
that host is the dashboard: its static files in an nginx image of their own
(`dashboard/Dockerfile`, `dashboard/deploy/dashboard.yaml`), two replicas,
in two compute Sites, that talk to nothing (#123). madAuth needs its Database for every sign-in: while that
Database fails over, sign-in is unavailable (53 s measured on the dev
cluster).

The console's sign-in methods (#222): passkeys, which sign in on their
own; e-mail & password and the e-mail link, each followed by a second
factor everyone must have, a passkey or the authenticator app (madAuth's
policy `required`: a user without one sets it up at their next sign-in,
before they are in); the authenticator app as a second factor only; and
Google and GitHub once an operator adds them, with a required second factor
too. madAuth keeps which methods are on in its database, not its
environment, so `platform.sh` passes only what they need (`PASSKEY_RP_ID`,
the platform domain, and `email.send_signin_link` among the sidecar's
webhook events) and an admin applies the methods once per installation with
`infra/madauth/sign-in-methods.sh` and an admin API key
(`madauth:settings:read` and `:write`), which stays out of the cluster.
Google and GitHub need an OAuth app per installation, whose client secret
the operator creates and enters in madAuth's admin dialog ("Sign-in
providers" in the dashboard): a provider takes an admin's fresh session,
never an API key. A user who lost every second factor needs an admin, who
resets their sign-in. Each session records the browser's address, which
the user sees in "Sign-in methods": madAuth takes it from the last entry of
`X-Forwarded-For` (`CLIENT_IP_HEADER`, #224), the address Traefik saw, as
an Account token's source ranges do (#214).

The API accepts three kinds of madAuth credentials as `Authorization:
Bearer` (#64, #87), and the session also as madAuth's cookie (#116, #120):

- a session token: a JWT (ES256, `typ: madauth-session+jwt`, issuer
  checked, no audience) verified against madAuth's JWKS, fetched from madAuth
  inside the cluster. A session may do everything its user may.
- an API key (`madauth_…`, opaque), which the user creates in madAuth and
  `oup` and scripts send. The control plane asks madAuth
  (`POST /auth/api-keys/verify`) whom it acts for and which scopes count, and
  reuses the answer for a minute, so a revoked key works for at most a
  minute more, but gets no new Postgres role in it (#143). `openupstream:read` allows every GET, `openupstream:write`
  everything, and never more than the key's Member may (#141): an API key
  never manages Members, invitations or Account tokens.
- an access token of `oup` (`typ: at+jwt`, ES256, issuer checked, `aud` the
  CLI's client ID, valid 15 minutes), verified against the same JWKS. `oup
  login` gets it with madAuth's device authorization grant (RFC 8628, madAuth
  0.7): it shows a code and opens the approval page, where the user signs
  in with any method they have and approves; over SSH it prints the URL and
  the code instead. It asks for `offline_access`, keeps the refresh token
  (30 days from its last use, rotated on every use) in
  `~/.config/openupstream/credentials.json` (mode 600) and stores each new
  one before it uses the new access token, one `oup` process at a time
  (a lock file), since madAuth ends the chain when a refresh token is used
  twice. Like a session, it may do
  everything its user may. It carries no e-mail address, so creating an
  Account still needs a session or an API key. The CLI learns madAuth's
  issuer and its client ID from `GET /v1/login`; `OUP_API_KEY` replaces the
  sign-in in CI. An admin registers the CLI once
  (`infra/madauth/register-cli.sh`); the approval page at madAuth's
  `loginUrl` comes with the dashboard's first page.

Besides these, the API accepts an Account token (`oup_tok_…`, #144, #148),
which madAuth knows nothing of: the control plane looks up the SHA-256 of
the secret in its own tables on every request, so a revoked token stops
at once, and records its last use to the minute. A token acts in its own
Account with the developer role or only its grants, never as owner; it
never manages the Account or sees its Members (403), and an expired one
gets 401 with a hint to roll it. `oup` and the SDK send it as
`OUP_API_KEY`, like an API key.

The dashboard's JavaScript never holds a credential: madAuth keeps the
session token in an HttpOnly cookie (`madauth_session`) for the platform's
host alone, which the browser sends to the API because the API is under
`/api` of that host (#120). No subdomain receives it. The API takes the
cookie for a session token only, never an API key, and only on a request
the browser marks `Sec-Fetch-Site: same-origin`. A page of another site,
or of a subdomain, can make the browser send the cookie but not that
header, so it is answered 401 like a request without a credential (CSRF).
The API sets no CORS headers: no other origin's script reads its answers.

The subject is a madAuth user, which can be a Member of several Accounts.
A signed-in user creates an Account with `POST /v1/accounts` and becomes its
first Member (#62) and owner
([ADR-0006](docs/adr/0006-invitations-roles-account-tokens.md)). A Member
is an `owner` or a `developer` of the Account, or has no role (#138);
"everything its user may" above means what that role allows. `accountsOf`
counts only the Accounts where the caller has a role, so every route's
Project lookup is the role check. A Member without a role reaches only
what their grants give (#139): a grant gives one Member one Database at
`read`, `write` or `owner` (`grants`, one row per Member and Database,
gone with either). `grantsOf` reads a caller's grants that count (in
Accounts where they have no role) with every request; only the routes
that read a Project or its Databases, `…/proxy` and the tunnel check look
at them (`reachedProjectOf`), so the Project appears with only the granted
Databases, and every other route still needs a role. The proxy allows the
grant's level and those below, and the tunnel check lets only a role or an
`owner` grant reach the primary (#140). Owners and developers list the
Members with their grants (`GET /v1/accounts/{id}/members`), a Member
without a role sees only themselves; owners change their roles (`null` for
none) and grants (`PUT`/`DELETE …/members/{id}/grants/{database id}`, one
grant per call, #147) and remove them, and anyone leaves (`DELETE
…/members/me`), never with an API key (#141).
Account tokens (#144, #148) take the same paths: a developer token's
Account is its `accountIds`, a token without a role reaches what its own
grants give (`account_token_grants`, read like a Member's), and it gets
Postgres roles of its own (`database_roles.account_token_id`), created
under a per-token advisory lock that every change of its rights takes
too. Owners create, rename, change the role of, roll and revoke tokens,
with a session or `oup login` only (`…/account-tokens`), and give them
grants (`…/account-tokens/{id}/grants/{database id}`); owners and
developers list them, never with a secret. A roll adds a secret and caps
the old one at 24 hours, not past its own expiry; revoking marks the
token (its row stays, since its marked Postgres roles point at it),
deletes its secrets and marks its roles as a removal does, and the
cleanup pass marks the roles of expired tokens. Built 2026-11-27 without
source IP ranges and the warning e-mail 14 days before expiry, tested
against Postgres in Docker, not yet run on a cluster. `oup token` manages
them; the dashboard shows no tokens yet, as it shows no Members.
The schema keeps an owner in every Account: a trigger locks the Account's
row and refuses to delete or demote its last one. Removing a Member marks
their and their API keys' Postgres roles in the Account's Databases in the
same statement and deletes their Secrets (the secrets pass deletes them
again for an hour); the Databases operator renders marked roles as
`ensure: absent` for as long as the Database lives, and a role is created
only for a Member whose role or grant allows its level, under a per-Member
advisory lock that a removal, a role change and a grant change take too
(#143). Taking a Member's role, lowering or removing a grant marks the
roles their role and grants no longer allow the same way, in the same
transaction (`dropUncovered`), and ends open `owner` sessions as a removal
does. An open `owner` session acts as `app` and
outlives its role, so a removal also deletes the database tunnel's pod in
each Project where the Member had an `owner` role, which ends every tunnel
there (the forwarder closes them all on SIGTERM; the Deployment starts a
new pod); it is recorded per role, and the secrets pass tries again within
the hour when it fails. Run on the Hetzner dev cluster (2026-11-17 and 18): both roles of
a removed Member were gone from Postgres 18 s after the removal and stayed
`absent` in the spec, their Secrets went the same second, new connections
and the Project were refused, a role given back was a new one; an open
`write` session through PgBouncer failed at once (`invalid role OID`), an
open `owner` session kept working as `app` until a rollout restart of the
tunnel ended it 6 s after the removal, and another Member's open session
in the Project reconnected after 18 s. The pod is deleted instead of the
Deployment restarted since, so that the control plane needs `delete` on
pods rather than `patch` on every Deployment; both end the old pod the
same way, and a deleted forwarder pod ended its tunnels in ADR-0005's run. `oup member` lists, changes roles and grants, removes and leaves.
madAuth tells the control plane when a user is deleted or an API key is
revoked (#143): its sidecar answers madAuth's `user.deleted` and
`user.api_key_revoked` at once and calls the internal API
(`DELETE /internal/v1/users/{id}`, `…/api-keys/{id}`), with a projected
token of madAuth's ServiceAccount, which `MADAUTH_CALLERS` admits. madAuth
sends an event once, so the sidecar keeps trying for up to an hour while
the control plane is away (doubling waits, at most five minutes); an event
is lost only if the sidecar itself restarts meanwhile, and the log says
so. A deleted user is removed from every Account and all their and their
keys' roles are marked, as a removal does; this removal alone may leave an
Account without an owner (the trigger lets it for that transaction), which
the control plane logs as an error for the installation's operator to
fix by hand. A revoked key's roles are marked and the key is recorded, so
role creation refuses it under a per-key advisory lock that the
revocation takes too, while the API may still accept it for that minute.
Both calls are idempotent.
Grants on Databases (#139, #140) are built and were run on the Hetzner
dev cluster (2026-11-27) with an owner, a Member without a role and a
developer, through the API and `oup`: before a grant the Member saw no
Project; with `write` on one Database they saw it and its Project's name
only, got 404 for the other Database, Services and Secrets, wrote rows
through `oup pg proxy` (creating a table was refused) and were refused
`owner`; ForwardAuth upgraded their tunnel to the Pooler and answered 403
for the primary and the other Database, while the developer reached the
primary. Lowering the grant to `read` removed the `write` role from
Postgres in 28 s, its Secret at once, and its login failed afterwards;
revoking removed the `read` role in 10 s and the Project from the
Member's list. The developer, with an open `owner` session and a `read`
grant, set to no role: their `owner` role on that Database and `write` on
the other were gone in 6 s, the tunnel pod was replaced and the session
ended, the `read` role stayed, and the primary answered 403 until the role
was given back. No `Forbidden` or error in the control plane's or the
Databases operator's log. Grants on other Resources are not designed.
Invitations by e-mail with a role or grants, accepted within 7 days by the
invited address, signing up first if it has no madAuth user, also while
sign-up is closed (decisions 142 and 213), are built: the API, `oup member
invite`, the dashboard's Account page and its `/invitations` page. Account
tokens' optional source ranges and the owners' e-mail 14 days before a
token expires are built too (decisions 144 and 214), and trust rules for
CI (decision 234, [ADR-0024](docs/adr/0024-trust-rules-for-ci.md)): a
token without a secret names the GitHub or GitLab.com runs it trusts, and
such a run exchanges its OIDC ID token at `POST /v1/account-tokens/exchange`
for a secret valid 15 minutes. Anyone
may sign up, but an Account needs a payment method (a Mollie mandate)
before it creates its first Resource (#65, #74). The control plane knows
nothing of payments; it enforces this with Holds (#78). An Account with a
Hold gets 402 when it creates a Resource, with the Holds listed; Projects
stay free, and existing Resources keep running. New Accounts start with the
Holds in `NEW_ACCOUNT_HOLDS` (`payment-method` for the hosted service), and
the billing service lifts that Hold once the Account has a mandate. Without
a billing service nothing is held, which is what someone who runs
openupstream themselves gets by default (Open question 16).

Until the hosted service can invoice (see "Gate before the first
invoice"), its sign-up is closed and `openupstream.com` offers a waitlist
instead (#86). madAuth asks the sidecar before it creates a user (its
`user.signing_up` webhook); with `SIGNUP=closed` the sidecar refuses every
address but those in `SIGNUP_ALLOW` (addresses or `@domains`, for us), and
madAuth shows the refusal, which points to the waitlist. Users who exist
keep signing in. Sign-up is open by default, so someone who runs
openupstream themselves changes nothing. The waitlist belongs to the
website (#215, [ADR-0021](docs/adr/0021-website-owns-waitlist.md)): its
form is a page of the site, which asks the public `GET /v1/signup` whether
sign-up is open and shows "Join the waitlist" or "Create an account"
accordingly, so madAuth's `SIGNUP` stays the one switch. The form posts to
the control plane, which serves the waitlist on a port of its own (8082,
with `SIGNUP=closed` only), plain HTML without script or cookies, under
`/waitlist` of the platform domain (`infra/ingress/waitlist-route.yaml`).
The consent text is the control plane's (`src/waitlist/consent.ts`), read
by the website when it is built, and the form sends its version: a form
from before a change is refused. An address
joins with a consent box and is stored as pending with the hash of a random
token, one per e-mail, so someone else asking for it breaks no link its
owner has; the control plane mails the token's link through SES with madAuth's
send-only key, and only that link puts the address on the list (double
opt-in), recording when and to which consent text. Every e-mail also has a
link that deletes the address at once; a link only shows a button, so a
mail scanner opening it changes nothing. An address gets at most one e-mail
an hour, and the page answers alike whether it is on the list already. The
cleanup loop deletes addresses unconfirmed 48 hours after their e-mail. The
privacy notice and the Impressum are pages of the website (`WEBSITE_URL`
names it to the control plane), the Impressum's text set when the site is
built (`IMPRINT_FILE`).

The public API (Hono, zod validation, `control-plane/src/api`) serves
Projects and their Databases, Buckets, Services, Domains, Routes and
Secrets in the caller's Accounts; another Account's
Project answers 404 (#61). A Database's state (`provisioning`, `ready`,
`degraded`, `unknown`) is read live from its Cluster. Its connection details
(the Pooler's in-cluster address, database and user `app`) are returned,
the password never: the Project's Services and Jobs get the whole URL in
their environment instead (#97). Members are listed, change roles, are removed and leave through the API (#138, #143), but are not added yet (decision 142).
`POST …/databases/{id}/proxy` gives the caller a Postgres role of their
own instead, created on the first ask, with its password, which the
control plane generates, seals with the Project's data key and writes
into the Secret CloudNativePG reads; Traefik asks `GET
/v1/database-tunnel` before it opens a tunnel to the Project (#126).

Deleting a Project or Database only marks its row; a cleanup loop in the
control plane carries the delete out (#58): every 30 s, on one replica at a
time (a Postgres advisory lock), it removes a deleted Database's Cluster,
Pooler and ScheduledBackup at once and again on every pass for 5 minutes (an
operator pass that read the row before the delete could still re-apply
them), deletes its backups, ObjectStore and row
after the backup retention window (#60), removes a deleted Project's
namespace once those 5 minutes are over and its Databases' objects are gone,
with its Services, Jobs and database tunnel (#188), and removes its row once
it has no Database or Bucket rows left. A deleted name is free
again at once. On the dev cluster a deleted Database's Cluster was gone in
19 s and its volumes 15 s later.

## Operators (`operators/`)

Thin reconcilers for the things no off-the-shelf operator does:

- routing table → Traefik `IngressRoute` and `Middleware`s per Domain
  (the Routes operator, `operators/src/routes`, #84), and a cert-manager
  `Certificate` per custom domain (#85). A static site's website settings
  in Garage are not an operator's: the control plane sets them, since it
  alone holds Garage's admin token
- Database → CloudNativePG `Cluster` (two instances, in two compute Sites),
  PgBouncer `Pooler`, backup schedule, the callers' own roles in the
  Cluster, and per Project with such a role its database tunnel (the
  forwarder, its Service, egress policy, ForwardAuth Middleware and
  IngressRoute, decision 126)
- Service → a Deployment under gVisor and a Kubernetes Service (the
  Services operator, `operators/src/services`, #93); like the Routes
  operator it deletes its objects that no row wants any more

The step from a control plane row to Kubernetes objects is a pure function
that returns the objects or a list of errors; the reconcile loop around it
only applies and compares. The Databases pass also lists the Clusters, since
one keeps its `shared_buffers` through a grow (decision 152). Next to its
pass the Databases operator runs the restart guard (`src/databases/pause.ts`),
which pauses a Database's Pooler while CloudNativePG restarts its primary:
a pure step function over the Cluster's phase and the primary's pod, and a
loop that applies `paused` under a field manager of its own
(`openupstream-restart-guard`), so the pass, which applies the Pooler
without that field, leaves it alone. A Pooler it paused carries an
annotation; when the operator starts it resumes those left paused. The CRDs of CloudNativePG and the Barman Cloud
Plugin are vendored in `operators/crds` at the versions we run, and their
TypeScript types are generated from them at build time (not checked in), so
a misspelt or removed field fails the typecheck.

The reconcile pass talks to Kubernetes through `@kubernetes/client-node`,
with server-side apply under the field manager `openupstream-operators`
(#47). The client serializes kinds it has a model for by the model's
attribute names, which differ in places (a NetworkPolicy's `from` is
`_from`); every object is first deserialized into that shape, so what is
sent is what was written (found on the dev cluster: the peers of every
NetworkPolicy had been dropped, which admitted all traffic). It only creates and updates: a Database's objects are deleted by the
control plane's delete of that Database or its Project, never because a row
is missing (#48). It runs in the cluster (`operators/deploy/`, one
replica) and makes a pass every 30 s with the rows from the control plane's
internal API (#49, #54). The pass is level-triggered: a missed change or a
restart costs at most one interval, and a pass that cannot get rows applies
nothing. The Databases, Services and Jobs operators are also woken by a change
(decision 178): each holds a long-poll on its rows, which the control
plane answers once they differ from what the operator has, woken by a
Postgres notification that a trigger sends on every write to a table the
rows are read from; a deploy then reaches the operator in about a second,
and the interval's pass stays for what the long-poll misses (dev cluster,
2026-11-29: the step fell from 18 s to under a second, a deploy from 27–43 s
to 7–17 s; Open question 38). A replica of the control plane that stops
(SIGTERM, at every deploy) answers these long-polls at once, and on all its
ports finishes the requests under way, for up to 20 s, closing each
connection with its last answer; only then does it leave the database
(`control-plane/src/drain.ts`). A new Database ran 61 s after its row was inserted on the dev
cluster. Each operator's RBAC is in `operators/deploy/`; the Databases
operator may create and patch, not delete.
`operators/scripts/reconcile-databases.ts` runs a single pass from this
machine, for the bootstrap.

The operators' image has two more entry points, each a DaemonSet on the
compute nodes with no part in reconciling: the CPU agent
(`operators/deploy/cpu-agent.yaml`, decision 115, see "Metering and
billing"), with the swap agent as a second container of its pod, which
writes each gVisor pod's swap limit to its cgroup (decision 193) and
stops the pod holding the most swap when its node runs out of memory and
swap together (decision 204), and the
bandwidth agent (`operators/deploy/bandwidth-agent.yaml`,
decision 122, see "Project isolation"), for which the image carries
`iproute2`.

The control plane and operators images are built by GitHub Actions and
pushed to GHCR as public packages (`ghcr.io/openupstream/{control-plane,
operators}`, tagged with the commit), and clusters run them pinned by
digest (#55).

## Products

### Postgres

- A Database is one Postgres database in a Postgres server (decision
  189, [ADR-0015](docs/adr/0015-several-databases-per-postgres-server.md)),
  which holds one or more Databases of its Project and has what this
  section says of a Database's instances, sizes, Home site, failover,
  versions and backups: "Database" below means its server there. A
  server is created with its first Database (`oup pg create main`) and
  deleted with its last; `oup pg create auth --server main` adds one
  (`{name, server}` on `POST …/databases`). Each Database has its own
  Poolers, which admit only its database, its own owner and groups
  (`oup_owner_<name>`, `oup_connect_<name>`, `oup_read_<name>`,
  `oup_write_<name>`), `CONNECT` only through its connect group, and,
  when added to a running server, a CloudNativePG `Database` resource,
  the control plane's call of `oup.setup()` (it reads `provisioning`
  until then) and a `db-<id>-rw` Service to the server's primary. A
  server from before (layout `app`) holds its one Database, named `app`
  inside, and takes no second. A restore restores a server (below). A
  Database deleted from a server that lives on has its Postgres name
  retired there until a control-plane pass (`databases/retired.ts`)
  finds neither its database nor its roles in Postgres any more, a few
  minutes later; then a new Database may take the name again. The
  bootstrap database's owner stays while the server lives (CloudNativePG
  sets its password at every promotion), its groups go; a new Database of
  that name gets that owner back with the same password. A server keeps
  its name when the Database it was named after is deleted: a create
  that would name a new server so is refused (409) and names `server`
  and `serverName` (`--server-name`).
- One CloudNativePG `Cluster` per Database, two instances: the primary in the
  Database's Home site (the default Site unless chosen), a streaming
  standby in another compute Site; a new Database needs room in its Home
  site and in one other compute Site. A development server (decision
  201, `tier: development`) runs one instance and one PgBouncer, both
  preferring its Home site, with no WAL archiving and no base backups,
  and needs room in its Home site only; a PATCH to production adds the
  standby (room outside the Home site) and the backups, one to
  development removes them, keeping the backups taken. Required pod anti-affinity on
  `topology.kubernetes.io/zone`, where each Site is one zone. CloudNativePG
  cannot place one instance on its own; it creates the primary first, and a
  preferred node affinity for the Home site puts it there, so the
  anti-affinity puts the standby in another Site. On a single-node dev
  cluster a Database runs one instance and one PgBouncer, with no standby
  (`layout` in the DatabaseConfig, decision 112).
- The nodes outside the compute Sites carry the taint
  `openupstream.io/quorum-only=true:NoSchedule`, and Databases and Services
  have required node affinity to compute Sites, so nothing customer facing
  ever lands on them, even when a compute Site is full or down.
- Kubernetes objects are named by id, not by name: the Cluster is
  `db-<database id>` in the namespace `project-<project id>`. Project and
  Database names are in the labels `openupstream.io/project-name` and
  `openupstream.io/database-name`, next to `…/project-id` and
  `…/database-id`; the Cluster passes all four on to its pods, Services and
  volumes, so usage can be attributed to the Database.
- Failover is automatic inside the one k3s cluster. CloudNativePG's primary
  isolation check (on by default) shuts down a primary that can reach neither
  the API server nor its standby. There is no CloudNativePG replica cluster.
  Measured on the dev cluster (2026-10-17, primary, operator leader and
  controller-manager leader all in the Site that went dark): no acknowledged
  write lost; writes through PgBouncer back after 88 s (node NotReady after
  42 s, operator leader in the other Site after 64 s, promotion at 84 s).
  The old primary rejoins as a standby (`pg_rewind`) when its Site returns.
  Runbook: `docs/runbooks/failover-test.md`.
- Failback is a declarative switchover back to the Home site once it is
  healthy, done from a runbook, not automatically. Writes pause for about
  15 s.
- Postgres versions (decisions 162, 220 and 221,
  [ADR-0022](docs/adr/0022-postgres-major-versions.md)): a new minor
  version comes with the platform's image of its major, as a rolling
  restart. A server is created on the major its customer picks
  (`postgresVersion`, `--postgres-version`, the dashboard's form): 17, 18
  or 19 (`POSTGRES_VERSIONS`), by default 18, the newest major past its
  first minor release. The DatabaseConfig names CloudNativePG's `standard`
  image of each major, pinned by digest (`postgresImages`). The major is
  shown wherever a server or Database is, and changes only when the
  customer asks: `PATCH …/postgres-servers/{id}` with a newer
  `postgresVersion`, `oup pg upgrade`, or the dashboard's Upgrade button,
  only from `ready` and never down. The operator gives the Cluster the new
  image and, with it, a new Barman `serverName`, so each major archives
  under a name of its own (`<cluster>-pg<major>`; the major a server was
  created with keeps the Cluster's name); CloudNativePG stops both
  instances, runs `pg_upgrade --link` (minutes, the server reads
  `upgrading`), and clones the standby again. Its ScheduledBackup is
  removed meanwhile and created again afterwards, which takes the new
  major's first base backup at once. Point-in-time recovery does not cross
  the upgrade: a restore to a time before it reads the previous major's
  archive into a server on that major, kept for the retention window after
  the upgrade, then deleted by the control plane's cleanup pass. A failed
  `pg_upgrade` Job makes the cleanup pass give the server its previous
  major back, which CloudNativePG takes as the rollback, and the API shows
  `failedUpgrade`. A major is offered until a year before its end of life;
  customers are told at least six months ahead, then upgraded in an
  announced window (not built: the first end of life is 17's, November
  2029). The platform's own servers stay on 17.
- Storage is local NVMe through TopoLVM (`infra/topolvm`), as thick
  logical volumes in the volume group `openupstream` on each compute Site
  (decision 109), which lies on a RAID 1 of the server's two disks
  (decision 118): a volume reserves its full size, so a node never
  promises more disk than it has and one Database filling its volume never
  stops another. The scheduler places an instance only where its size
  still fits (Kubernetes' storage capacity tracking). 10 GB of each group
  stay free.
- A Database is resized through the API, `PATCH …/databases/{id}` with
  `memoryMb` and `storageGb`, and `oup pg resize` (decision 110). Storage
  only grows, online: TopoLVM extends the volume and its filesystem
  without a restart (8 GB in about 3 s once applied). More memory, and
  the CPU share that follows it, resizes the running pods in place
  (decision 152, `resourcesUpdateStrategy: inPlace` of CloudNativePG 1.31
  on Kubernetes' in-place pod resize): no restart, no switchover, client
  connections stay open. Measured on the dev cluster (2026-11-28, 512 MB
  to 2 GB and 1 to 2 GB while two clients wrote through the Pooler): the
  same pods with no restart, the new limit in their cgroup about a second
  after the operator's pass, no failed write and no gap in the writes.
  `shared_buffers` needs a restart, so it keeps its value through a grow
  and becomes a quarter of the memory when less memory restarts the
  instances (below); the added memory works at once as the kernel's page
  cache. The operator's pass lists the Clusters for that: it gives a
  running one the `shared_buffers` it has, and applies no Cluster when it
  cannot list them.
  Less memory makes CloudNativePG restart the standby, then the primary
  in place, so it stays in its Home site, as does a pod Kubernetes cannot
  resize in place; the primary's smart shutdown waits at most
  30 s for PgBouncer's connections (CloudNativePG's default is 180 s), and
  PgBouncer retries a failed login after 1 s instead of 15 s. Measured on
  the dev cluster: one write pause of 12 s, 1.5 minutes in all, against
  16 s and 4 minutes with the defaults (2026-11-28, 2 to 1 GB: 14 s, 26
  failed writes, 67 s in all); a switchover paused 8 s but left
  the primary in the other Site. Through such a restart the clients'
  connections are held (decision 152): the Databases operator's restart
  guard looks at the Clusters every 3 s and, when CloudNativePG's phase
  says a primary is being restarted, pauses the Database's Pooler.
  PgBouncer lets running transactions finish, closes its connections to
  Postgres, which ends the smart shutdown at once, and queues what the
  clients send; the guard then looks at the primary's pod every 250 ms and
  resumes the Pooler when the new one has the primary's label and is
  Ready, after 60 s at the latest. Measured on the dev cluster
  (2026-11-28, 1 GB to 512 MB): the Pooler paused for 14 s, a client
  holding one connection and one connecting anew for each write waited
  16 s and lost no write; a client with a 2 s connect timeout failed 6
  times, as nothing can hold a client that does not wait. This needs the
  `app` user's password to be ours (decision 156, below). The API reports `resizing` until the
  Cluster asks for the row's sizes, no volume is still growing and every
  instance runs with the row's memory: a resize its node has no room for
  waits on the pod, where the Cluster's status does not show it.
  Growing is refused while the Account has a Hold, and with 507 when the
  nodes lack room: a new Database needs its storage (TopoLVM's free space)
  and its memory (a node's allocatable memory less what its pods request,
  RuntimeClass overhead included), less where the node's free CPU is
  short of that memory's share (decision 151),
  on a node in each compute Site, a grow the extra on the nodes holding
  its instances. Without the check the row (and the bill) took a size the
  volume never reached, and a Database too large for any node stayed
  `provisioning`. When Kubernetes cannot be asked, the size is accepted
  unchecked rather than refusing every create. A grow that fails anyway
  (two requests taking the same room) reads `resizing` and fires the alert
  `DatabaseVolumeResizeFailed`, or `DatabaseMemoryResizePending` for
  memory (decision 158), where the kubelet defers the pod's resize; it
  completes by itself once there is room.
- Storage grows by itself (decision 111): on by default, without a limit
  unless the customer sets `maxStorageGb`; `autoGrow: false` leaves it to
  resizing. A pass of the control plane every 30 s reads each volume's use
  from the platform's Prometheus (`kubelet_volume_stats_*`, `PROMETHEUS_URL`)
  and, once a Database's fullest volume is 90% used, raises `storageGb` by
  half (at least 1 GB), never past the maximum, by less if the nodes have
  less room, through the same row change as a resize. It skips a Database
  whose volume has not reached its last size yet, and one whose Account
  has a Hold. A volume that fills up anyway, faster than a pass, stops
  Postgres; CloudNativePG then waits in the phase `Not enough disk space`
  for its PVCs to grow but does not grow them when the Cluster's size
  rises (dev cluster, 2026-11-15), so the pass grows the PVCs of such a
  Cluster once it has its row's size, whether grown by itself or by a
  resize. The primary then waits out Kubernetes' crash-loop back-off
  (up to 5 minutes) before it starts again. Without Prometheus nothing grows by itself, and neither where the volumes are a node's own disk (`DATABASE_VOLUMES=shared`, a single node, decision 124); `DatabaseVolumeFull`
  (over 95% for 10 minutes) catches every Database that did not grow:
  auto-grow off or at its maximum, a held Account, a full node, or a
  runaway writer that growth keeps up with until the node is full.
- PgBouncer through a CloudNativePG `Pooler` of type `rw`, so it follows the
  primary: `db-<database id>-pooler`, two instances with one per compute
  Site (one for a development server), replaced one at a time when their template changes (decision
  197), transaction pooling with `max_prepared_statements` so drivers'
  prepared statements work. Session features (`LISTEN`, advisory locks,
  `SET`) need a direct connection to the Cluster. Each Pooler pod opens
  at most 40 connections to Postgres (`max_db_connections`), whatever the
  number of roles; a client past that waits (decision 173). TCP keepalives and
  `tcp_user_timeout` drop connections to a primary in a dark Site, which
  sends no reset (#50).
- A second Pooler of type `ro`, `db-<database id>-pooler-ro`, set up the
  same, reaches only the standby (decision 157): the read URL, for queries
  that must not load the primary and may read data a moment old. Nothing
  answers there while no standby is ready, by choice: a new connection
  fails within about a second, and a query already waiting is failed after
  30 s (`query_wait_timeout`; PgBouncer's 120 s would hang every read for
  two minutes through a Site outage). Its connections to Postgres live
  30 s (`server_lifetime`), since a standby that is promoted keeps the
  connections it has. A single node has no standby and no such Pooler.
  Measured on the dev cluster (2026-11-28): every read came from the
  standby and a write was refused (`read-only transaction`); with a write
  every 100 ms the newest row a reader saw was 20 to 130 ms old; the
  standby's pod deleted, a held connection waited 15 s and lost nothing,
  new connections failed meanwhile; the standby stopped for a minute, the
  held connection's query failed after 30 s and the primary's writer lost
  nothing; after a switchover reads were still answered by the new
  primary for 35 s, then by the new standby (without the 30 s limit:
  still after 40 s, with PgBouncer's limit of an hour to go).
- Reachable from inside the cluster by the Project's Services and Jobs,
  and from a Member's own machine with `oup pg proxy` (decision 126): a
  WebSocket per connection through
  Traefik at `pg-<project id>.<customer domain>` to the Project's
  forwarder, and a Postgres role of the caller's own per access level.
  At `owner` it reaches the primary past the Pooler, for migrations.
- A Cloudflare Worker reaches a Database without a public endpoint
  (decision 239): the customer runs `cloudflared` as a Service without a
  port that names the Database, and Hyperdrive connects through that tunnel
  to the Pooler, over the TLS PgBouncer offers (`client_tls_sslmode`
  `prefer`, a certificate of the Cluster's own CA), as an Account token's
  role. The platform has no part of its own in it; the guide is
  `website/src/content/docs/docs/cloudflare-workers.md`.
- The `app` user's password is generated by the control plane when a
  Database is created, sealed with the Project's data key (`app_password`
  in its row) and rendered by the secrets pass into two Secrets in the
  Project's namespace (decision 156): `db-<id>-app` with the password, which
  Services and Jobs read, and `db-<id>-app-scram` with its SCRAM verifier
  (the salt derived from the Database's id, so every render gives the same
  one), which the Cluster names as its application Secret. CloudNativePG
  sets that password again whenever an instance becomes primary, and
  applies a verifier as it is, where it would encode a cleartext password
  with a new salt: PgBouncer logs in to Postgres with the keys of the
  client's own login, and after a new salt its next login failed and took
  the waiting client's connection with it, on every restart, switchover
  and failover (dev cluster, 2026-11-28: the salt changed with each, and
  not once with a verifier). A Database from before the change, and the
  platform's own two, keep the Secret and password CloudNativePG generated.
- Always on, 256 MB memory floor, pgvector enabled (created in the
  application database at bootstrap). The memory limit is also the request;
  `shared_buffers` is a quarter of it when the Cluster is created and
  after every restart for less memory (decision 152). A server keeps 3%
  of its storage as WAL beyond what recovery needs (`wal_keep_size`, 64 to
  512 MB; none on a development server) and a replication slot holds at
  most a fifth of it (`max_slot_wal_keep_size`), both changed by a reload
  (decision 210). CPU is requested in proportion to
  the memory, a quarter core per GiB (the compute servers' 16 threads per
  64 GB), with no CPU limit (decision 151): an instance is guaranteed that
  share on a busy node and uses idle cores beyond it. Memory is the one
  size; `oup pg resize --memory` scales both. The image is CloudNativePG's
  `standard` image of the server's major (decision 220), so the DB tier
  does not run under gVisor; only the customer's SQL runs inside.

### Object storage

- Garage with replication factor 3, one zone per Site, `consistent` mode.
  Every object is stored once in each Site; reads and writes need two of
  three, so they keep working while any one Site is down. It runs from our
  own manifests (`infra/garage`): a StatefulSet with one node per Site, the
  third Site included, that find each other through Kubernetes; the layout
  (a node's zone is its Site) is assigned once when the cluster is set up
  (#83).
- Keys and buckets are managed by the control plane through Garage's admin
  API (`control-plane/src/garage.ts`). A Bucket is a Garage bucket with the
  Bucket's name as its global alias and a key of its own that may read and
  write that bucket and no other; the API shows the key with the Bucket,
  since Garage keeps the secret (#81). The key is also an owner of its
  bucket in Garage, for its CORS rules (#165). Creating one calls Garage while the
  request waits, and the row is recorded only once Garage has both: a 201
  means the Bucket is usable, a Garage outage is a 503 (#82).
- Deleting a Bucket deletes every object in it; nothing is kept, unlike a
  Database's backups. The DELETE deletes its key at once, so nothing written
  afterwards is lost unnoticed; the cleanup deletes the key too if Garage
  was unreachable then, empties the bucket with the control plane's own key
  and deletes it. The name stays taken until then (#82).
- An API key with only `openupstream:read` sees a Bucket's key id but not
  its secret, since the Bucket's key may write (#81).
- `oup bucket` lists, creates, shows and deletes the linked Project's
  Buckets. `show` prints the endpoint, the region and the key's id; only
  `show-access-key` prints the secret, and `export-env` writes what an S3
  client reads into an env file without showing it (#133).
- Traefik's entry point cuts a request after 60 s (its default
  `readTimeout`), so a single PUT has to finish within a minute; S3 clients
  upload large files in parts anyway. Raising it for the S3 routes only
  needs an entry point of their own.
- The S3 API is served through Traefik, virtual-hosted style only
  (`<bucket>.s3.<customer domain>`), so every request is attributable to one
  Bucket for metering. Bucket names are hostnames, so they are unique across
  all Projects. One wildcard certificate covers them (DNS-01, #69).
- Between Traefik and Garage's S3 API is nginx, a second container in
  every Garage pod (`infra/garage/garage.yaml`, port 3905). Traefik leaves
  `Content-Length: 0` out of a request without a body, as Go's HTTP client
  does; clients that sign that header (`aws s3 rm`, `aws s3 sync --delete`)
  were refused by Garage, which wants every signed header present. nginx
  sets it on requests that have neither a length nor a transfer encoding
  and changes nothing else. The control plane and Loki reach Garage
  directly on port 3900 (#134).
- CORS rules are the customer's, set with the Bucket's key through the S3
  API (`aws s3api put-bucket-cors`) and kept by Garage; the control plane
  holds no copy. A browser can then upload to the Bucket with a presigned
  URL. An owner key could also delete its bucket and change its website
  settings behind the control plane: nginx refuses `DeleteBucket` and
  every bucket-level request with a `website` query key with 403, and, so
  that neither can be spelled another way, bucket-level requests whose
  query keys contain a percent sign. A Bucket created before gets owner for
  its key in the next cleanup pass (`buckets.key_is_owner`) (#165).
- No bucket event notifications (Garage does not implement them).

### Static sites

- A public Bucket served at a Domain through the routing table, using
  Garage's website endpoint behind Traefik (#84). Creating a Route turns the
  Bucket into a website in Garage (`index.html` for a directory) while the
  request waits; deleting its last Route turns that off again. Only the
  website endpoint is public this way: the Bucket's S3 API still needs its
  key.
- The Route's path prefix is stripped: `/docs/guide.html` on the Route
  `/docs` serves the object `guide.html`, so one built site can be mounted
  at any prefix.
- SPA fallback is a Garage routing rule: a 404 serves `index.html` with
  status 200. Garage keeps it per Bucket, so every Route to one Bucket has
  the same setting (#84).
- Cache headers are object metadata, set when `oup site deploy` uploads each
  file: files with a content hash in the name get
  `max-age=31536000, immutable`, `index.html` gets `no-cache`, everything else
  `max-age=300`. Files uploaded with another S3 client keep whatever headers
  that client set; ingress does not rewrite them.
- `oup site deploy <dir> --bucket <name>` makes the Bucket mirror the
  directory (#88): it uploads only files whose MD5 differs from the
  object's ETag, every `index.html` after the other files, so a client that
  loads the new one finds the assets it names, then deletes the objects the
  directory no longer has; `--keep` leaves them, `--force` uploads every
  file, rewriting the headers of objects another client put there. Dotfiles stay out, except
  `.well-known`. It uses the Bucket's own key, which the API hands to a
  caller who may write.
- Compression (gzip, brotli, zstd) at Traefik. No CDN; customers who want one
  put Cloudflare in front.

### Containers

- The customer's image from any registry. Pull credentials are stored as a
  Secret and rendered as an `imagePullSecret`. Every deploy resolves the tag to
  a digest and pins it, so restarts and rescheduling run the same image. We do
  not run a registry.
- Deploy from a Git repository happens in the customer's CI (decision 229,
  [ADR-0023](docs/adr/0023-deploy-from-git-in-the-customers-ci.md)): the
  GitHub Action `openupstream/openupstream/actions/deploy` builds the
  repository's Dockerfile, pushes the image to the customer's registry
  (`ghcr.io/<owner>/<repository>` with the run's `GITHUB_TOKEN` by
  default), tagged with the commit, and deploys
  `<repository>:<sha>@<digest>` with `oup` to the Services and Jobs it
  names, Jobs first. They must exist: the action changes only the image,
  and checks the names before it builds. Without names it builds and
  pushes only. Its own steps beyond other actions are
  `actions/deploy/deploy.sh`, tested with a fake `oup`; the workflow
  `deploy-action.yml` runs the action's build and push on every change to
  it.
- Three modes: Service (HTTP, 1..N replicas, no scale-to-zero), Cron job,
  One-off job (started through the API only).
- Under the `gvisor` RuntimeClass. Plain runc with untrusted images is not
  acceptable on shared nodes, and a virtual machine per pod (Kata
  Containers) was measured and not taken: slower for a browser and more
  memory per pod (decision 166).
- Services with two or more replicas are spread across the compute Sites;
  single-replica Services run in the Home site of the Project's Databases.
- A Service is a row in the control plane (#92): `POST …/services` with its
  image, port, replicas, memory and CPU, `PATCH` to change it, `POST
  …/services/{id}/deploy` to resolve the same tag again, `DELETE` (409
  while a Route serves it). Its state (`deploying`, `running`, `degraded`)
  is read live from its Deployment. The Services operator stamps the
  Deployment with the spec version it applied (pinned image, replicas,
  resources, port, Site, Secrets version; `serviceSpecVersion` in the sdk),
  and until it carries the version the row asks for now, the Service is
  `deploying`: a change is never reported `running` on the old version
  before the operator's next pass (#94), nor while an old pod is left
  (its new pod is not available yet, decision 177). The control plane resolves the tag to
  a digest while the request waits, with the registry's token flow: an image
  the registry does not have, or will not serve with the given credentials,
  is a 400, a registry that cannot be reached a 503, and nothing is written.
  Only a new image, new credentials or a deploy resolve again, so scaling
  never moves the image.
- The registry is the customer's choice, so the control plane reaches it
  over https only and refuses one whose name resolves to a loopback,
  private, link-local or shared address: a Service cannot make the control
  plane call into the cluster or a private network. The check is made when
  the name is looked up; a registry that changes its DNS answer before the
  request is not caught.
- Pull credentials (`registryAuth`, a username and password) are sealed with
  the Project's data key like a Secret's value and never returned. The
  control plane renders all of a Project's into one
  `kubernetes.io/dockerconfigjson` Secret, `project-registry-auth`, an entry
  per Service under its image's repository (`ghcr.io/acme/api`), which
  kubelet matches as a prefix of the image it pulls; every Service names
  it in `imagePullSecrets`. Two Services of one Project that pull the same
  repository with different credentials share one entry. Credentials go
  only to their own registry: a new image at another registry drops them,
  and a redirect to another host is followed without them.
- Without a `homeSite` of its own, a single replica runs in the Home site of
  the Project's oldest live Database, else in the default Site.
- The Services operator (#93) runs each Service as a Deployment `svc-<id>`
  with the image by digest and `runtimeClassName: gvisor`, and a Kubernetes
  Service of the same name for its Routes, and a second one named after
  the Service itself: its private address inside the Project,
  `http://<name>:<port>`, shown as its `privateUrl` (decision 233, see
  "Project isolation"). A Service without a port is a
  worker (#98), such as a queue consumer on `SKIP LOCKED` (#8): no
  Kubernetes Service, no readiness probe (it is ready once it has run for
  5 s, so one that crashes at start does not replace the old pods;
  decision 181), and
  no Route may serve it, nor may a routed Service drop its port. A pod
  with a port is probed by TCP every second until it first listens (a
  startup probe, restarted by the kubelet after 5 minutes without), then
  every 5 s for readiness (decision 181). A single replica has a
  preferred node affinity for its Site, so it moves to the other when that
  one fails; two or more have a hard topology spread over the compute
  Sites that leaves out a dark Site's tainted node (as in decision 46).
  Rollouts start the new pods before stopping the old ones (decision 146),
  all of them at once (`maxSurge: 100%`, decision 230), so for a moment
  twice the replicas run, unless the Service chose `stopFirst` (decision
  161), which stops every old pod before a new one starts (Kubernetes
  `Recreate`):
  an old pod with a port keeps serving for 5 s after it leaves its Service's
  endpoints (a `preStop` sleep, done by the kubelet), so Traefik has
  stopped sending to it before it gets SIGTERM, and every pod has 120 s
  from deletion to SIGKILL to finish its requests or work. A pod requests
  its configured CPU and memory, both billed as configured (decision 195);
  memory is also its limit. A Service's memory request then follows its
  measured use (decision 193): a control-plane pass sets it in place, and
  the pod template takes it over at the next deploy (see below). Its CPU limit is its
  configured CPU times its CPU burst, 1, 2 (the default) or 4 (decisions
  192 and 198,
  [ADR-0016](docs/adr/0016-services-burst-cpu-and-overcommit-memory.md)):
  the pod is guaranteed its configured CPU when the node is busy and uses
  idle cores up to its limit; each burst has its own price per configured
  core-hour, and what a pod bursts is not metered. gVisor shows the
  container that limit, rounded up, as its number of cores.
  The memory sizing pass (`control-plane/src/services/sizing.ts`, decision
  193) runs every 5 minutes on one replica: for each Service, the peak of
  its pods' working set over 7 days (cAdvisor, gVisor's sandbox included)
  × 2 after an hour of history, × 1.5 after a day, × 1.25 after a week, at
  least 64 MiB and at most the limit, changed only by 10% or more unless
  use went above it. It writes `memory_request_mb` and resizes the
  Service's running pods in place (`pods/resize`, no restart); a deploy
  copies it to `template_memory_request_mb`, which the operator renders,
  so a sizing change does not roll a Service, except a raise the kubelet
  cannot apply in place for lack of room, which the next pass of either
  replica (within 5 minutes; 5 seconds in the test) writes to the template, rolling the Service
  onto nodes with room (decision 204);
  a new configured memory starts the history again at the limit. Compute
  nodes have encrypted swap for short peaks (`infra/swap`), the kubelet
  evicts below 100 MiB available (a last resort, never reached in the
  test), and the swap agent stops the pod
  holding the most swap once memory and swap are nearly gone together
  (decision 204). Jobs keep their request at their limit. A pod may write 2 GiB to its
  container's filesystem and logs (`ephemeral-storage`, decision 121;
  `/tmp` is a tmpfs inside gVisor's sandbox and counts as memory instead),
  the same for every Service and Job and not billed: the kubelet evicts a
  pod above it, so a Service's pod is replaced by a new, empty one and a
  Job's run ends. Nothing a container writes there outlives its pod
  anyway; data belongs in a Database or a Bucket. The scheduler counts
  100 MiB of it per pod, so the limit is not reserved on the node's disk.
  A Service with two or more replicas also gets a PodDisruptionBudget
  `svc-<id>` (decision 160), so draining a node stops one of its pods at a
  time. Pods mount no
  ServiceAccount token. A Service that names Secrets (decision 170) reads
  its own Kubernetes Secret `svc-<id>-env` with `envFrom` and does not
  start before it exists; its Variables are in the container's `env`,
  before the platform's entries, and one of a name the platform sets for
  the pod is left out. A Variable's value arrives as given: each `$` is
  doubled in the manifest, so Kubernetes replaces no `$(NAME)` in it. A
  Service may have a `command` (the entrypoint) and `args` of its own, as a
  Job may, instead of its image's (decision 239); their `$` are doubled
  too. A version of the Secrets it names on the pod
  template rolls the Service when one of them changes. The control plane
  records that version only after it wrote the new values, so pods never
  restart into the old ones.
- A Service or Job reaches the Databases its definition names, and no
  other (decision 173, [ADR-0014](docs/adr/0014-a-container-reaches-the-databases-its-definition-names.md);
  until then every one got every Database of its Project, #97). Its
  `databases` list names each with `own`, the default, or `owner`. For
  each it gets `DATABASE_URL_<NAME>` (the name upper-cased, `-` as `_`),
  pointing at the Database's Pooler, and next to it
  `DATABASE_READ_URL_<NAME>`, pointing at the Pooler to its standby
  (decision 157); the first one's also as `DATABASE_URL` and
  `DATABASE_READ_URL`. One that names none gets no URL, holds no
  database password and cannot connect to a Database's pods.
- The network follows the list. The egress policy of the customer's
  containers (`service-egress`, `job-egress`, decision 93) reaches the
  pods of their own namespace but those of a Database (CloudNativePG's
  `cnpg.io/cluster` label, on instances and Poolers). For each Database
  that Services name, the Services operator applies
  `service-database-<id>`, and the Jobs operator `job-database-<id>` for
  Jobs: egress to that Database's pods on 5432, for the pods whose
  Service or Job id is one of those that name it. The pods are chosen by
  the id they carry anyway, so a changed list takes effect without a
  rollout, and the policies are applied before the one that leaves the
  Databases' pods out. This is the customers' containers' side, not the
  Databases' as ADR-0014 first had it: `project-isolation` is one object
  all four operators apply, and narrowing it would leave a Database's
  pods without any rule, or with the old one, until each operator has had
  its pass. What it does not cover: a pod in the namespace that is not a
  Service's or a Job's, of which there is the database tunnel alone, with
  an egress policy of its own. While a Service waits for its pre-deploy
  Job, its old pods lose a Database the new definition no longer names.
- With `own` the URL's user is a Postgres role of the definition's own in
  that Database: `svc_<name>` or `job_<name>`, the name's `-` as `_`. The
  control plane makes its row when the definition is stored
  (`definition_roles`), with a generated password sealed with the
  Project's data key, and writes that into the Secret `pg-role-<id>`,
  which CloudNativePG reads the role's password from and the pods read
  through a `secretKeyRef`. The Databases operator adds the role to the
  Cluster as a member of `oup_connect` and of nothing else, so what it
  may do is what the Database's owner granted it in SQL. While the
  definition exists but does not name the Database, the role stays
  without a login and keeps its grants; a deleted definition's role is
  deleted (next). A Service or Job waits for its role (decision 186): the
  rows the operators read name a role only once its Database has said it
  is there with its login, and mark the definition `held` until then, so
  the operators leave its objects as they are (a new one gets none), a
  Job is `deploying` and starts no run, and a Service's pre-deploy run
  does not start. A pass of the control plane, every second on one
  replica, asks each Database that has such a role: Postgres itself, as
  `oup_admin`, whether the role is in `pg_roles` and may log in; a
  Database from before `oup_admin` through its Cluster's status, where
  CloudNativePG lists the roles it has set a password for. A role waits
  again from the moment its login is taken away, so also when its
  Database is named again or a new definition takes over a dropped
  role's name. A Database that cannot be asked is asked again; what runs
  keeps running meanwhile. On the Incus cluster a new role was there
  1 to 2 s after the deploy (2026-11-29). A Service or Job with
  a name longer than 59 characters cannot have a role of its own, nor can
  one in a Database from before the group roles (`databases.group_roles`):
  both are refused, and can name the Database with `owner`.
- A deleted Service's or Job's role is deleted with its grants, so a name
  is never taken over with what an earlier definition was granted.
  Postgres drops no role that holds grants, and nothing of the platform's
  is a superuser in a customer's Database, so a Database gets at its
  creation: `oup_cleaner`, a role without a login that is a member of the
  owner and (kept so by its Cluster) of every Service's and Job's role;
  `oup.drop_owned(role_name)`, a function that runs as it, takes only a
  name of the form `svc_…` or `job_…` and runs `DROP OWNED BY`, in a
  schema the Database's owner has no right on (its body quoted with
  `$fn$`: the SQL at a Database's creation reaches Postgres as container
  arguments, where Kubernetes turns `$$` into `$`); and `oup_admin`, a role
  that may execute that function and nothing else, with a password the
  control plane generates, seals and writes into `db-<id>-admin`. A pass
  of the control plane, every 30 s on one replica, connects to the
  primary of each Database that has a role left by a deleted definition,
  as `oup_admin` over TLS, calls the function for that role and marks it
  dropped; the Databases operator then names it `absent` in the Cluster,
  its Secret is removed, and its row goes a day later. A Database that
  cannot be reached is tried again; the role has no login meanwhile. The
  Databases operator applies `database-admin`, which admits the control
  plane's pods to the Databases' pods on 5432. The control plane
  connects to a customer's Database for this and to ask whether a role
  is there (above), both as `oup_admin`, and for nothing else. A Database
  from before the function (`databases.cleanup`) keeps such a role,
  without a login. The role's row is held while the function is called,
  so a new definition of the name takes the role over either before, and
  it is left alone, or after, without grants. What this does not cover: a
  grant the owner makes to the role in the seconds between the function's
  call and the Cluster's `DROP ROLE` (a migration that still names it)
  keeps the role from being dropped, and it stays, without a login, with
  that grant.
- With `owner` the URL is the one every container got before: the user
  `app`, its password from the Database's `db-<id>-app` Secret (the
  control plane's, decision 156; CloudNativePG's for a Database from
  before).
- In both cases the operator writes only a `secretKeyRef` (as
  `OUP_DATABASE_PASSWORD_<NAME>`, also in the environment) and a `$(VAR)`
  reference in the URL, so the password stays in the Project's namespace.
  A pod waits for that Secret. The named Databases, and who the
  containers log in as, are part of the spec version: a Service rolls
  when its list changes. These variables win over a Secret or Variable of
  the same name. A Database that a definition names cannot be deleted
  (409, naming them).
- A Job (#95, [ADR-0003](docs/adr/0003-jobs.md)) is a row like a Service:
  `POST …/jobs` with its image, optional `command` (the entrypoint) and
  `args`, memory, CPU, a timeout (default 1 h, at most 24 h) and an
  optional `schedule` (five cron fields or `@hourly`…`@yearly`) read in an
  optional IANA `timeZone` (default UTC); `PATCH`, `POST …/deploy` and
  `DELETE` as for a Service. A Job with a schedule is a Cron job. Its image
  is pinned at deploy and its pull credentials go into
  `project-registry-auth` like a Service's, so every run starts the same
  digest without asking the registry.
- `POST …/jobs/{id}/runs`, with optional `args` and `env`, starts a
  One-off job from any Job while the request waits: the control plane
  copies the `jobTemplate` of the Job's CronJob into a Kubernetes Job, owned
  by the CronJob but not controlled by it, with the run's arguments, so the
  CronJob's history limits and overlap rule count only scheduled runs. An Account with a Hold starts
  none (402). Runs are read live from Kubernetes, scheduled and started
  alike; there is no run history in the control plane.
- A Service may name one Job of its Project as its pre-deploy Job
  (decision 173): the platform runs it, and waits for it, before each
  rollout of the Service, so a schema change has run before the new pods
  start. Every change of the Service is a deploy. It sets the Service
  `pending` in the statement that stores the change, and while it is
  `pending`, `running` or `failed` the Services operator leaves the
  Service's own objects as they are (a new one gets none), so nothing
  else rolls it either. A pass of the control plane, every 3 s on one
  replica, starts the run once the Job's CronJob carries its current
  definition and the Service's own roles are there in their Databases
  (decision 186), so the run can grant them what the Service needs, as a One-off job named after the Service's deploy number,
  and reads its outcome: `succeeded` lets the rollout go; `failed` (also
  a run stopped before it finished) holds it until the next deploy. The
  API's states for it are `pre-deploy` and `pre-deploy-failed`, with the
  run's id; `oup service deploy` waits for both steps and exits 1 with
  where the run's output is. A Job that a Service names this way cannot
  be deleted (409).
- Every deploy of a Service is timed, step by step, for us (decision
  177): the statement that stores a change adds a row to
  `service_deploys`, from the request's arrival, and a pass of the
  control plane, every 3 s on one replica, closes it once the Service is
  `running` on the change, from the timestamps Kubernetes keeps anyway:
  the pre-deploy run's start and end, the first new pod's creation,
  scheduling, container start and Ready, the kubelet's image pull from
  the pod's `Pulled` event, and the last new pod's Ready. Only the end is
  the pass's own observation. The steps (registry, pre-deploy wait and
  run, the operator, scheduling, image pull, container start, readiness,
  the further replicas, completion) add up to the whole time and are
  exported as histograms on the metrics port, with a Grafana dashboard
  "Service deploys" (`infra/monitoring/dashboards`). A deploy replaced by
  a newer one is `superseded`, one whose pre-deploy run failed
  `pre-deploy-failed`, one of a deleted Service `deleted`, one not running
  after an hour `timed-out`; those are counted without steps. The rows
  outlive their Service and go with their Project. Not timed: a rollout
  from a changed Secret value (the secrets pass, not a change of the
  Service), and Jobs. Run on the Hetzner dev cluster (2026-11-29) with
  `infra/dev-cluster/deploy-times-benchmark.sh`: all 17 deploys closed
  `running`, each within 2 s of how long `oup service deploy` waited, the
  histograms reached Prometheus (summed over both replicas, as the pass's
  lock moved between them), and the dashboard's queries answered. What
  the numbers say is Open question 38.
- The Jobs operator applies one CronJob `job-<id>` per Job, suspended when
  the Job has no schedule, with the pod rules of a Service (gVisor, image
  by digest, its configured CPU and memory requested, memory as the limit
  and CPU limited to the request times the Job's CPU burst, no ServiceAccount token, `envFrom` its
  own `job-<id>-env` when it names Secrets, its Variables, the Databases'
  URLs, the egress policy), in the Job's
  Site by preference. A Service or Job with a grant on a Key or a Mail
  domain is the one exception to "no ServiceAccount token": it runs as a
  ServiceAccount of its own, bound to no role, with a token that only the
  key API or only the mail API accepts (decisions 168 and 262).
  It carries the spec version of the row (`jobSpecVersion` in the sdk);
  until it carries the current one the Job is `deploying` and a run is
  refused with 409, so no run starts from an old template. A run is never
  retried (`backoffLimit: 0`), a Cron job never overlaps its previous run
  (the due one is skipped), every run is stopped at its Job's timeout, and
  a finished run stays 24 hours, so its logs can be read; a Cron job keeps
  at most its last 3 successful and 3 failed scheduled runs. A scheduled
  run more than 5 minutes late is skipped, so a Cron job does not catch up
  on what it missed. The Secrets are not part of the spec version: a run's
  pod reads them when it starts. Deleting a Job deletes
  its CronJob, and Kubernetes its runs.

### Functions

A Function answers the requests of a Route itself, with code the customer
brings: what a CloudFront Function or Lambda@Edge does on AWS (decision
159, [ADR-0010](docs/adr/0010-functions.md)).
Customers know them as Front Functions (decision 212); the API, `oup`
and the code say Function.

- A WebAssembly component of the `wasi:http/proxy` world (WASI 0.2), from
  any language that compiles to one: Rust, Go (TinyGo), JavaScript
  (ComponentizeJS), Python, C#. A Route targets it like a Bucket or a
  Service, and it gets the path as it came, prefix included.
- It reaches the Project's Buckets and Services it names as origins at
  `http://<origin name>/…` (a Bucket through its website endpoint, picked
  by the `Host` header), and the internet, public addresses only.
- One shared runner (`function-runner/`, Rust on wasmtime) serves every
  Project's Functions: a Deployment in the platform's namespace with a
  replica in each compute Site, under gVisor, reached only from Traefik,
  which names the Function in `x-oup-function`. A fresh instance per
  request, with a memory limit (default 64 MB, at most 512), a CPU budget
  (default 50 ms, at most 60 s, counted in 1 ms ticks the guest runs
  through) and a deadline (default 30 s, at most 60 s, decision 211); no files
  and no sockets, its only way out the runner's outgoing HTTP, which
  checks the address after the DNS lookup and lets it reach the nodes'
  own addresses on 80 and 443 only (decision 105).
- Admission (decision 227), before an instance is made: at most the
  Function's `concurrency` (default 10, at most 100) of its requests run
  at once per Site (in each runner replica), and one more is answered at
  once `429 Too Many Requests` with `Retry-After: 1`. Each running
  request also reserves its Function's memory limit from its replica's
  pool (`MEMORY_POOL_MB`, 1.5 GiB of a 2 GiB limit), and one that does
  not fit gets `503` with `Retry-After: 1`, our capacity, which alerts
  (`FunctionRunnerFull`). Neither is billed; both are counted in
  `oup_function_refused_total` by reason and show in the Function's log.
  Two replicas, fixed, until traffic numbers say otherwise. A dev
  cluster short of memory may run smaller replicas
  (`FUNCTION_RUNNER_MEMORY_MB`, decision 237).
- Its environment is the Secrets and Variables it names, as for a Service
  (decisions 170 and 216), written into its own Kubernetes Secret
  `fn-<id>-env`; a request's stdout and stderr go to the runner's log,
  marked with the Function's id, and `GET …/functions/{id}/logs` streams
  that Function's lines of it, with a line per request (decision 219)
  that has the HTTP status the client got (decision 236).
- The runner reads its Functions from a JSON file (the Secret
  `function-runner-config`, since it carries their Secrets, decision 217)
  and again when it changes; it fetches each Function's component by
  digest from the control plane's components port, checks its SHA-256 and
  keeps it in an emptyDir; a component that fails to load or to fetch
  keeps its last version, and Functions running the same component share
  one compilation.
  Measured (2026-11-28, prototype): 39 MiB with one Function, 40 MiB with
  50 sharing a component, about 1.5 MiB more per distinct component, a
  request through the example to its Bucket in 0.4 ms.
- Billed by requests and CPU time (decision 211): `function_requests` and
  `function_cpu_ms`, the ticks its guest ran through, from counters the
  runner keeps per Function; memory and wall time are included, the
  response bytes are egress. The runner serves the counters on a port of
  its own (9090, only Prometheus admitted), metering reads them by the
  hour like every other unit, and the Project's usage shows each
  Function's last hour (decision 218).
- The API (decision 216): `POST …/function-components` takes the
  component's bytes (`application/wasm`, at most 32 MiB, refused unless
  its preamble is a component's) and keeps them per Project, by their
  SHA-256, in the control plane's Database; `…/functions` creates a
  Function naming a component by digest, its limits (checked against the
  runner's maxima), its origins and its Secrets and Variables. Origins are
  kept by foreign key, so a Bucket or Service a Function names is not
  deleted, and a Service keeps its port; an origin Bucket is served by
  Garage's website endpoint while a Route or a Function uses it. The
  Functions operator reads every Function from `GET /internal/v1/functions`
  (`FunctionRow`) and the runner fetches components from the control
  plane's port 8085, open to the namespace `function-runner` only. A
  component no Function names is deleted a day after its upload.
- The Functions operator (`operators/src/functions`, decision 217) writes
  that Secret from the Functions, the values of each one's `fn-<id>-env`
  and the nodes' addresses, and the NetworkPolicies the static manifest
  cannot hold: the nodes on 80 and 443 only, and in each Project whose
  Functions name a Service, the runner admitted to those Services' pods.
  The Routes operator sends a Route to a Function to the runner through an
  ExternalName Service in the Project's namespace, with a Middleware
  that sets `x-oup-function`.
- Customers use them like Services: `oup function deploy <name>
  <file.wasm>` uploads the component and creates the Function or changes
  what differs (`--memory`, `--cpu-ms`, `--timeout-ms`, `--concurrency`,
  `--origin`, and
  the environment flags of `oup service deploy`), `oup function list`,
  `show`, `delete` and `logs`, and `oup route add <address> --function
  <name>`; the SDK's `uploadFunctionComponent` (the raw bytes as
  `application/wasm`), `listFunctions`, `getFunction`, `createFunction`,
  `updateFunction`, `deleteFunction` and `functionLogs`; the dashboard's
  "Functions" section, a card per Function with its component, limits,
  concurrency, origins, Secrets and Variables, last hour, log and delete, and Routes to
  Functions under Domains. Deploying a component is `oup`'s, not the
  dashboard's. The website has the product page `/front-functions` and
  the guide `/docs/front-functions/`.
- Built: the runner, its image and manifests (`infra/function-runner`,
  installed by `platform.sh` in the namespace `function-runner`),
  `examples/functions/site-router` (ProjectMatch's CloudFront Function,
  ported), tested by `function-runner/test.sh`, the API above, the
  Functions operator and Routes to Functions (decision 217), metering
  (decision 218), the log stream (decision 219), `oup function`, the
  SDK's methods (not released yet) and the dashboard, run end to end on
  a Hetzner dev cluster (2026-12-01: the site-router example in front of
  a Bucket from both Sites, the counters scraped and Traefik's name for a
  Function's Route matched by the meter, `oup function deploy`, `logs`
  and `oup usage`).

### Keys

Designed (decisions 167 to 169, [ADR-0012](docs/adr/0012-keys.md)). Built
so far (Build order 10, steps 1 and 2): managing Keys (`GET`, `POST
…/keys`, `…/rotate`, `DELETE`, `…/restore`, `oup key`), grants to
Services and Jobs (`PUT`, `DELETE …/keys/{id}/grants/{service or job id}`,
`oup key grant`, `oup key revoke`), their pods' identity and the key API
(`control-plane/src/keys/api.ts`), the call records with `oup key log`,
the rate limits, `@openupstream/sdk/keys` for use inside a container, and
the dashboard's Keys section of a Project (read only: the Keys, their
grants and their newest calls), the demo app `keys` and the guide
(`website/…/docs/keys.md`).

- A Key is a symmetric key of a Project that never leaves the platform:
  its Services and Jobs call the key API to encrypt and decrypt with it,
  what AWS KMS does for ProjectMatch today. Its material (32 random bytes
  per version) is stored in the control plane's Database under the
  Project's data key, like a Secret's value, and no call returns it.
- The key API is a port of the control plane of its own (8084), reached only
  from customer pods: `POST /v1/keys/{name}/encrypt` and `…/decrypt`, with
  a plaintext of at most 4096 bytes and an optional context of strings
  that is authenticated and must be given again to decrypt. AES-256-GCM;
  the ciphertext, `oupk1.<key id>.<version>.<data>`, is the customer's to
  store. `rotate` adds a version, and old ciphertexts keep decrypting.
  A deleted Key is kept 7 days, refusing calls, and can be restored.
- A grant names a Service or a Job and a Key at `encrypt`, `decrypt` or
  `both`. A Service or Job with a grant gets a ServiceAccount bound to no
  role and its pods a projected token for the audience `openupstream-keys`,
  valid an hour, which the key API checks with a TokenReview. The egress
  policies allow the control plane's pods on that port. Members and
  Account tokens cannot encrypt or decrypt.
- Every call is recorded for 30 days (time, Key, Service or Job,
  operation, outcome, context; never plaintext or ciphertext), read with
  `oup key log`, and limited to 20 a second per Service or Job and Key on
  each control plane replica. Equal calls within a minute (the same
  Service or Job, Key version, operation, outcome and context) are one
  record with their number and the time of the first (decision 232).
  Calls above the limit are counted per minute as well.

### Mail

Designed (decisions 240 to 245, 248 to 251, 253, 255, 257, 258, 262, 265,
266 and 270,
[ADR-0025](docs/adr/0025-mail.md), [ADR-0027](docs/adr/0027-mail-delivery-engine.md)).
Built so far: Mail domains, the queue, the sender, sending, Delivery
events, the Suppression list, the webhook, the send limit, the pause,
the platform alerts and metering (Build order 20, steps 2 to 7). Sending only, and for
transactional mail: codes, notifications, receipts.

- A Mail domain is a domain of the customer's that a Project sends
  e-mail from, any address at it. It is no Domain of the routing table:
  the same name may be both. Adding one (`POST …/mail/domains`, `oup mail
  domain add`, the dashboard) answers the DNS records to set (decision
  241):
  - DKIM, required: two CNAMEs, `oup1._domainkey.<domain>` and
    `oup2._domainkey.<domain>`, to `<mail domain id>.oup1.dkim.oupmail.net`
    and `<mail domain id>.oup2.dkim.oupmail.net`. The keys behind them are
    the platform's, shared by all Mail domains (decision 253): two
    2048-bit RSA keys, each published once as a wildcard TXT record
    (`*.oup1.dkim.oupmail.net`, `*.oup2.dkim.oupmail.net`), so nothing is
    written to DNS when a Mail domain comes or goes. The control plane
    signs with one of them and rotates without the customer: it replaces
    the other's record, waits and switches. The private keys are wrapped
    by the key-encryption key. Each Mail domain's CNAMEs have a name of
    their own, so a record for one domain can later override the
    wildcard. A pass resolves the CNAMEs (decision 255): both
    right makes the Mail domain verified, which is also the proof of
    ownership, and a verified one whose records are gone for 72 hours is
    unverified again and refuses sends. A lookup that fails counts as
    nothing found out, never as a missing record. Several Projects may
    claim one domain; the CNAMEs name one claim, which takes the domain
    from the one verified before.
  - Bounce subdomain, optional: a CNAME `bounce.<domain>` (the label is
    the customer's choice) to `bounce.oupmail.net`, which has the MX and
    SPF records. With it the envelope sender is at the customer's domain
    and SPF aligns; without it the envelope sender is at
    `bounce.oupmail.net` and DMARC passes by DKIM alone.
  - DMARC: recommended and shown as present or missing, not required. A
    policy at a domain above counts.
- Sending (decision 242): `POST /v1/projects/{id}/mail/messages` with
  `from`, `to`, `cc`, `bcc`, `replyTo`, `subject`, `text`, `html`,
  `attachments`, `headers` and an optional idempotency key, answered 202
  with the Message's id. At most 50 recipients and 10 MB a Message. A
  Member or an Account token with the developer role may send; a Service
  or Job sends without a secret through `@openupstream/sdk/mail`, by a
  grant on the Mail domain and its pod's projected token, as with Keys:
  the mail API, a port of the control plane of its own (8086), takes the
  same Message from customer pods (decision 262), with a token for its own
  audience. The 10 MB count the Message as it is sent, where an attachment
  is a third larger than its file. The same idempotency key within 24 hours
  answers the first Message. A `bcc` recipient is named in no header. Each
  replica admits 24 MiB of request bodies at a time, 12 MiB of one
  Project, and answers 503 above that; requests of at most 256 KiB have
  room of their own (4 MiB, 1 MiB of one Project), so that others' large or
  slow ones do not hold up a sign-in code, and a body has 30 seconds to
  arrive.
  No SMTP submission (Open question 50), no templates: the customer
  sends finished content.
- The control plane refuses a Message whose `from` is at no verified Mail
  domain of the Project, whose Account is paused or over its send limit,
  or that has no recipient left after those on the Suppression list are
  taken out (422); a Message that keeps some recipients answers the others
  as `suppressed`. It builds the MIME message, signs it with the platform's
  DKIM key and puts it in the queue, in its own Database: the Message
  with its signed bytes once, sealed with the Project's data key like a
  Secret's value and opened only when a delivery is leased, and a
  delivery for each recipient. The bytes are deleted when the Message's
  last delivery has ended; its envelope, subject and size stay.
- The sender is ours (decision 248,
  [ADR-0027](docs/adr/0027-mail-delivery-engine.md)), no mail server
  product: `operators/src/mail-sender`, once in each compute Site on a
  labelled node with an address used for nothing but mail. It is an
  ordinary pod (decision 257): its NetworkPolicy lets it reach DNS, the
  internal API and port 25 at public addresses, nothing else, and lets in
  only the internet's mail servers, to the port it listens on. Its
  connections to port 25 leave from the mail address by a rule on the
  node, which the mail address agent (`operators/src/mail-address-agent`,
  a DaemonSet on the mail nodes, on the node's network with NET_ADMIN)
  keeps; the sender sends nothing until the agent has confirmed its
  rule. It reaches neither the control plane's Database
  nor a DKIM key: it leases deliveries from the internal API with its
  ServiceAccount token, as the operators fetch their rows, and reports
  each outcome there. A lease lasts 5 minutes and counts as an attempt
  when it is given (decision 258); a delivery whose lease
  ran out is leased again, so after a crash between a recipient's
  server's answer and the report a delivery can be sent twice. Each
  sender leases for its Site's pool, and for the other's too once that
  Site's sender has not asked for 2 minutes. Nothing of this passes
  Traefik.
- Turns and limits (decision 249). Deliveries are leased in turns per
  Account: the oldest ready one of every Account before the second of
  any, so one Account's backlog holds up nobody else's. A destination is
  whoever runs the recipient domain's mail servers, read from the
  registrable domain of its first MX host that has an address, so every
  domain hosted at one provider counts as that provider. Per destination a sender holds at
  most 2 connections and sends at most 5 messages a second, up to 20 on
  one connection. No tuning per provider: at Mail's volume these limits
  are seldom reached, and when they are, mail is late, not lost.
  Starting values.
- Retries (decision 249). A "try later" answer (4xx), a timeout or a
  failed connection is tried again after 1, 5, 10, 20 and 40 minutes, 1,
  2 and 4 hours and then every 4 hours, and given up as a bounce after
  72 hours. When a destination defers at connection or sender level, the
  sender opens no new connection to it for a minute, doubling up to 30
  minutes; deliveries that wait for it meanwhile go back to the queue
  without having used an attempt. The recipient domain's MX records are used, its address
  record without them, and a null MX is a bounce. A mail server whose
  name resolves to a private, loopback or link-local address is refused,
  as for a Service's registry, so no recipient domain points the sender
  into the cluster. IPv4 only. STARTTLS where offered, TLS 1.2 or
  newer, the certificate not verified, as between mail servers; whether
  a delivery was encrypted is in its event. MTA-STS and DANE: Open
  question 52.
- Outcomes (decision 250). A 250 is delivered. A 5xx is a bounce of one
  of three kinds, by its enhanced status code and, without one, its
  text: the address does not exist or is disabled (5.1.x, 5.2.1), which
  puts it on the Suppression list; the mailbox is full or the message
  too large (5.2.2, 5.3.4), which does not; and refused for its content
  or our reputation (5.7.x, the sender's address in 5.1.7 and 5.1.8, a
  blocklist named), which does not either and counts against the sending
  address in a platform alert (below). The API calls them
  `address`, `undeliverable` and `refused`; a reason that cannot be told
  is `undeliverable`, and a delivery nobody took within 72 hours is
  `expired`, a fourth. A recipient domain that does not exist, or that
  takes no mail (a null MX), is `address`. The control plane classifies,
  the sender only says what was answered. The customer gets events, never
  a bounce message.
- Each sender listens on port 25 of its mail address for what comes
  back, and for nothing else: it never relays and never sends an answer
  by mail. The mail address agent leads that port to the sender's pod
  (port 2525) by a second rule in its table, a destination translation
  that leaves the source address as it is (decision 265). No STARTTLS
  there. A delivery's envelope sender is `b-<delivery id>.<MAC>` at
  the bounce host or the customer's bounce subdomain, the MAC made by
  the control plane, so nobody can report a bounce for a delivery that
  was not theirs to receive. A bounce notice (RFC 3464) to such an
  address is read and reported as a bounce of its kind. A complaint
  report (RFC 5965) to `fbl@` the bounce host is matched to its delivery by
  the envelope sender it names, where it does. Otherwise it is matched to
  its Message by a header of ours in the message it returns (its id with
  a MAC, too), and to the recipient by the address the report names, or
  because the Message had only one. The address goes on the Suppression
  list. When a report hides the address and the Message had more than one,
  the complaint is an event without a recipient, once per Message, counts
  against the Account and suppresses nobody. What names no delivery of
  ours is dropped. A delivery bounces once and complains once, also after
  it was delivered; while the control plane cannot be reached the sender
  answers "try later".
  At most 1 MB a message and 10 connections from one address; anything
  else is refused at `RCPT TO`.
- Libraries, for the well-specified parts only: nodemailer (MIT-0, no
  dependencies) for the SMTP client in the sender and for building and
  signing the message in the control plane, smtp-server (MIT-0) and
  mailparser (MIT) for what comes back. The queue, the turns, the limits
  and the retries are ours.
- A Delivery event is what happened to a Message for one recipient:
  accepted, delivered, deferred, bounced, complained. Kept 30 days, read
  through the API and `oup mail log` and sent to a webhook the Project
  names, signed. A bounce of the kind `address` or a complaint puts the
  address on the Project's Suppression list, which the customer may read
  and remove from; Messages queued before that are still tried. The
  cleanup pass deletes events after 30 days, and then the Message with its
  recipients. The Suppression list stays until the Project goes.
- The webhook (decision 265): one URL per Project, https only, called by
  the control plane once per event as
  [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks)
  has it, with an HMAC-SHA256 signature. The secret is shown when the
  webhook is made or the secret replaced; the old one then signs beside
  the new for 24 hours. A call may come twice and out of order; the event's
  id tells. Only a 2xx within 15 seconds counts. A webhook that fails is
  offline as a whole: its events wait, and one call at a time tests it,
  after 5 seconds, 1, 5 and 30 minutes and then every hour, each time with
  the event tried least recently. Once one is taken, the rest follow, at
  most 4 at once. An event that fails again although others were taken
  since is retried by itself, 8 times. An event waits at most 72 hours; it
  stays in the log. The URL is the customer's choice, so the address is
  checked in the lookup the connection is made with, one that is not
  public is refused, no redirect is followed, and of the answer only the
  status is read and shown.
- Sending pools (decision 243): the probation pool and the main pool, an
  address each to start with: the main pool's in the default Home site,
  the probation pool's in the other compute Site. A new Account sends
  from the probation pool to at most 200 recipients in 24 hours and moves
  to the main pool 14 days after its first Message, once 1,000 were
  delivered and while it is not paused; a pass does it every minute.
  Starting values, to be set with real traffic. While a compute Site is
  down, both pools send from the other's address, and nothing waits for
  the lost node: the queue is in the control plane's Database. The DNS
  records list every address from the start, so adding one changes
  nothing for customers.
- The pause (decision 266, `src/mail/standing.ts`): an Account is paused
  when, of its last 7 days, at least 10 deliveries and 5% of those that
  ended were bounces for a missing address, or at least 3 complaints came
  that are 0.1% of the delivered; a Message counts one complaint, however
  many come. While it is paused, sends are refused with 403 and what is
  queued waits: it goes out once the pause is lifted, or ends as a bounce
  (`expired`) after 72 hours. Only an admin lifts a pause, on the Platform
  page; its rates and its clean history then start anew, its send limit
  does not. Admins can pause an Account too. The owners get an e-mail
  when it is paused and when that is lifted, through the platform's own
  sender (decision 66). What an Account sent and what came of it is
  counted per Account and hour (`mail_account_hours`, kept 8 days), and
  whose a Message was is kept 30 days (`mail_message_accounts`), so
  deleting a Project gives back neither, nor escapes a complaint that
  comes later.
- The mail hosts live under `oupmail.net` (decision 245), a zone at
  bunny.net like the others: `out<n>.<site>.oupmail.net` as each
  address's reverse DNS and greeting name, `bounce.oupmail.net`, the
  DKIM keys' names, and the mailboxes `abuse@` and `postmaster@`. Our
  own e-mails keep `@openupstream.com` and are sent as a customer's are,
  from a Mail domain of the platform Project, once Mail is live
  (replacing decision 66).
- The send limit (decision 251): an Account out of probation sends to at
  most 10,000 recipients in any 24 hours, raised for an Account that
  asks, after a look at its history (an admin sets it on the Platform
  page). One more is refused with 429, a Message whole or not at all. It
  is counted by the hour, so a recipient counts for up to 25 hours. `GET
  …/mail/sending`, `oup mail status` and the dashboard's Mail section show
  what is left. It keeps Mail to transactional use and the sender within
  what it delivers well.
- Metering and price (decision 244): each recipient the API accepts is
  one unit, €0.25 net per 1,000, a bounced one included and one refused
  for the Suppression list or the send limit not; a Message's bytes times its
  recipients count as the Project's Egress. Hourly Usage events of the
  Mail domain (`mail_recipients` and `egress_gb`, decision 270; "Metering
  and billing"). No free allowance beyond decision 209's month under €1.
- Platform alerts (decision 266, `rules.yaml`, group `mail`), from what
  the control plane serves on its metrics port (`src/mail/metrics.ts`,
  read from the rows): a due delivery that waited 10 minutes
  (`MailQueueWaiting`), a pool's sender that has not asked for 5
  (`MailSenderSilent`), three deliveries in an hour turned away with a
  blocklist named (`MailAddressBlocklisted`), a destination that refuses
  a fifth of a pool's deliveries (`MailDestinationRefusing`) or for which
  five have waited over an hour (`MailDestinationWaiting`), and an Account paused by a threshold
  (`MailAccountPaused`, for a day). No blocklist is asked: we learn of a
  listing from the servers that refuse us (Open question 52). The
  dashboard's admins see each Account's pool, send limit, rates and pause.
- A self-hosted installation has Mail off by default
  (`MAIL_HOST_DOMAIN`). It needs a domain
  for its mail hosts, the two wildcard TXT records with its DKIM keys in
  that domain's zone, which the control plane shows its admins (the
  Platform page, `GET /v1/admin/mail`), and addresses with
  port 25 open both ways and reverse DNS.

## Routing and domains

- The routing table lives in the control plane: `Domain → [(path prefix →
  Bucket | Service | Function)]` (a Function: decision 159, not built
  yet). A Domain belongs to exactly one Project and its Routes target only
  that Project's Buckets, Services and Functions, so ingress never crosses
  namespaces. A Function's Route reaches the shared runner the way a
  Bucket's reaches Garage, through an ExternalName Service in the
  Project's namespace.
- Every Project gets a default hostname under a separate customer domain,
  `openupstream.app` (#68), that is on the Public Suffix List, so one
  Project's site cannot set cookies for another's. The hostname is
  `<project>-<random>.openupstream.app`, its suffix chosen once (#71): the
  Project's default Domain, created with the Project. One wildcard
  certificate, `*.openupstream.app`, is the default certificate of
  Traefik's TLS store, so no default Domain needs one of its own (#84).
  Bucket hostnames (`<bucket>.s3.openupstream.app`) live there too.
- A public Service (decision 182) has a hostname of its own there,
  `<service>-<random>.openupstream.app`, made like a default hostname
  from the Service's name: asked for with `public: true` when the Service
  is created or changed (`oup service deploy --public`, a box on the
  dashboard), shown as its `publicHostname`. It is a Domain row of the
  kind `service`, verified from the start and tied to the Service by a
  foreign key that cascades, with one Route `/` to that Service, so the
  Routes operator, the wildcard certificate and metering treat it like a
  default Domain. It is none of the Project's Domains in the API: not
  listed, and no Route can be added to it or deleted from it. `public:
  false` deletes it, and with it its Route; public again, the Service gets
  a new hostname. Only a Service with a port can be public, and a public
  one keeps its port unless the same change makes it private. Toggling it
  is no deploy: the pods stay.
- `openupstream.com` is only for our own services (#67). The hosted
  service is at `console.openupstream.com`, its platform domain (#123): the
  dashboard, madAuth under `/auth/*` and `/.well-known/*` (on the same site
  as the dashboard, as it requires) and the API under `/api` (#120).
  `openupstream.com` itself is the product's welcome page and never shows
  the dashboard; until the hosted service opens for sign-up it offers the
  waitlist (#86). Another installation serves the dashboard at its own
  platform domain and has no waitlist unless it closes sign-up.
  The product pages, the documentation (`website/`, #130), the waitlist's
  form, the privacy notice and the Impressum (#215) are served there from
  a Bucket of a Project of ours, an ordinary custom domain, and the
  workflow `website.yml` deploys the site on every merge that changes it.
- Both zones are hosted on bunny.net DNS (see Ingress and failover).
- A custom domain is routed and gets a certificate only after the Account
  proves ownership with a TXT record at `_openupstream.<domain>`. A Domain
  appears in the routing table at most once; a new claim needs a new proof.
  A pending claim does not reserve the hostname: several Projects may claim
  it, the first to publish the proof gets it, so nobody can squat a hostname
  they do not own. The proof is a random token per claim, looked up through
  the cluster's resolver when the Account asks for verification
  (`POST …/domains/{id}/verify`) and not checked again afterwards (#85).
  The cluster's resolver caches a missing record for up to 30 s, so a
  verify right after publishing it may need a retry.
  Hostnames under the customer domain and our own domain cannot be claimed,
  nor one another Project has verified. Deleting a custom domain deletes
  its Routes; the default Domain goes only with its Project.
- DNS hosting (decision 246,
  [ADR-0026](docs/adr/0026-dns-hosting.md)): managed in the dashboard's DNS section and with `oup dns`
  (decision 264); off until an installation has nameserver names of its own
  (Build order 21). A Project may have DNS zones: a domain name with its
  records (A, AAAA, CNAME, MX, TXT, CAA, SRV, NS; zone files imported and
  exported), kept in the control plane's Database as the desired state;
  what the nameservers answer is the truth about the domain. An operator
  makes a DNS provider behind an interface, bunny.net first, match it: it
  applies changes, reads back what the provider has and puts right what
  differs, records the Database does not have included. A zone is deleted
  there only when its deletion is in the Database; one of ours that the
  Database does not know is logged and keeps answering (decision 256).
  Every zone and record shows whether it is applied, waiting or refused
  by the provider, as the operator reports it to the internal API;
  the delegation and the DS records above it are asked of public DNS, every
  minute until the domain is delegated to us (and, if signed, has had its DS
  record) and every ten minutes after. A
  new zone is pending and takes records. The Account proves to the
  platform that the domain is its own, in one of two ways. By the same
  TXT proof as a custom domain, at the domain's present DNS provider: the
  zone is published at once and active when the domain is delegated to
  the installation's nameserver names, which are names of our own that
  resolve to the provider's nameservers. Or, for a domain with nowhere to
  put a TXT record, by delegation: the zone has nameserver names of its
  own below those, and is published and active once the parent zone's NS
  records are these; nothing answers for the domain in between. A platform record points a name,
  the apex included, at the ingress name and follows its health checks (at
  bunny.net a CNAME, flattened at the apex: decision 252). It stands
  beside MX, TXT and other records at the apex only, and its TTL is always
  60 s. A hostname of a published zone added as a Domain of the same
  Project gets its platform record by itself and needs no TXT proof
  (decision 259): it is verified, and its Routes served, once the provider
  has the record and public DNS delegates the zone to us alone, so its
  certificate is never asked for before the name leads here. At a name
  that has records already, or that a wildcard answers for, they stay and keep answering; the Domain shows
  that it does not point here, and pointing it here (`oup domain point`, a
  button in the dashboard) replaces its A, AAAA and CNAME records and no
  others. A Domain shows the CAA records of its zone that keep Let's
  Encrypt from issuing its certificate; they are not refused. A zone that is
  delegated to us can be signed (DNSSEC, decision 260), with the DS record
  shown for the registrar and the time from which to enter it; signing
  stops only once that record is gone there and from resolvers' caches. A later TXT
  proof by another Account takes a name over only from a zone the domain
  is not delegated to; a proof by delegation takes it over from any. A
  zone may be a whole domain or a subdomain, but published zones never
  lie below one another (decision 254): when a Project proves
  `example.com`, its published zone `app.example.com` moves into it, and
  across Projects the second one is refused. A Project with a DNS zone cannot be deleted until its
  zones are, and deleting an active zone asks for the domain's name.
  Zones, records and queries have no price, but an Account needs a
  payment method before its first DNS zone (decision 65). An installation's
  admin can take a zone from its Project (`POST
  /v1/admin/dns-zones/release`): it is pending again, with another token.
  An Account may
  have 10 zones, pending ones included, and a zone 1,000 records, both
  settings of the installation; its admins raise an Account's limit. The
  hosted service's nameserver names are `ns1.oupdns.net` and
  `ns2.oupdns.eu`, in two domains kept only for this.
  Without a configured provider an installation has no DNS zones. Customers whose
  DNS stays elsewhere use the CNAME as before.
- A Route sends a path prefix (`/` or `/a/b`, no trailing slash) to a Bucket,
  optionally with SPA fallback, to a Service or to a Function (decision
  159; the Route is stored since decision 216, served once the Functions
  operator is built). A Service and a Function get the path as it came,
  prefix included (#93); only a Bucket's prefix is stripped.
  Like the platform's own routes, Traefik gives up connecting to a
  Service's pod after 1 s and retries GET and HEAD on another; the longer
  prefix always wins, whatever the method (explicit rule priorities). A Bucket, Service or Function that a
  Route of one of the Project's Domains still targets cannot be deleted (a
  public Service's own Route goes with it); deleting a Domain deletes its
  Routes, and deleting a Project deletes its Domains at once, so nothing of
  it is served any more.
- The Routes operator applies, every 30 s, one IngressRoute per Domain and
  Resource in the Project's namespace (`domain-<id>-bucket-<id>`,
  `domain-<id>-svc-<id>`), so Traefik's per-rule metrics name the Resource
  for metering (decision 114); the rules of several IngressRoutes for one
  hostname compete by priority alone, as within one. A Middleware per Route that sets the Host
  header to the Bucket's name (how Garage's website endpoint finds the
  Bucket) and one that strips the prefix. It reaches Garage through an
  ExternalName Service in that namespace, since Traefik does not route
  across namespaces. A custom domain also gets a cert-manager Certificate
  there, which its IngressRoute uses. Unlike the Databases operator it
  deletes: objects of its own that the routing table no longer has (#84),
  a Certificate's Secret with it (#85).
- `oup domain` and `oup route` manage both from a terminal, as the
  dashboard's Project page does. A Route is named by its address, the
  hostname with the path, or the path alone on the default Domain (#135).
- Traefik and cert-manager do ingress and TLS; certificates for custom
  domains use HTTP-01, since their zones are not ours (nor, for now, in a
  zone we host: open question 53). Wildcards
  (`*.s3.openupstream.app` for the Buckets) need DNS-01, which cert-manager
  solves on bunny.net through a community webhook, pinned and reviewed
  (#69). Port 80 redirects every request to HTTPS, except the HTTP-01
  challenges: the same ClusterIssuers pick an HTTP-01 solver for
  Certificates labelled `openupstream.io/component=routes`, whose challenge
  Ingress Traefik serves on port 80 ahead of the redirect, which has the
  lowest priority. Traefik's Ingress provider sees only those solver
  Ingresses (#85). A custom domain thus needs its CNAME to
  `ingress.<customer domain>` before its first Route: the Certificate is
  requested with it, and after a failed attempt cert-manager waits an hour
  before the next. Deleting and re-adding the Route starts over. A Domain
  in a DNS zone of its Project waits by itself (decision 259).

## Project isolation

- One Kubernetes namespace per Project, `project-<project id>` (Project names
  are only unique per Account and can change), default-deny NetworkPolicy, also
  between Projects of the same Account. Ingress only from Traefik; Projects
  reach each other only through public Routes. The platform Project's
  namespace, where the control plane runs, also admits the operators on the
  internal API's port.
- The NetworkPolicy `project-isolation` (#89) lets a Project's pods accept
  connections from each other (a Service to its Database's Pooler, a
  standby to its primary), from Traefik's namespace and from
  CloudNativePG's operator in `cnpg-system`, which asks each instance for
  its status; nothing else. Every operator that applies a Project's
  namespace applies it right after the namespace, before anything else goes
  in, so no pod of a Project runs unisolated. The operators' exception in
  the platform namespace is a second policy in `control-plane/deploy/`.
- Inside a Project, a Service with a port is reachable from the Project's
  other Services and its Jobs at `http://<service name>:<port>` (decision
  233), without being public: a Kubernetes Service named
  after it, which resolves only in the Project's namespace. No policy is
  added for it: `project-isolation` admits the Project's own pods, and
  `service-egress` and `job-egress` let them connect within the namespace.
  These calls do not pass Traefik, so they are plain HTTP, not metered and
  not limited there. From outside the Project a Service is reachable only
  through a Route or its public hostname (decision 182).
- The forwarder of a Project's database tunnel (decision 126) is a pod of
  the Project, so `project-isolation` admits Traefik to it and it to the
  Databases; its own policy `database-tunnel-egress` lets it reach DNS and
  CloudNativePG's pods on 5432, nothing else.
- The NetworkPolicy `database-metrics`, applied by the Databases operator
  with each Project that has a Database, adds one exception for
  CloudNativePG's pods only (`cnpg.io/cluster`): Prometheus's pods in
  `monitoring` may reach their metrics ports, 9187 and 9127 (decision
  106). No other pod of a Project, and no other pod in `monitoring`.
- Egress to the internet is allowed. A Service's pods may connect only to
  DNS, their own Project's namespace (its Databases' Poolers) and public
  addresses: the
  NetworkPolicy `service-egress` (#93) leaves out every loopback, private,
  shared and link-local range, which holds the cluster's pod and service
  networks, the nodes' private addresses and metadata endpoints. Their
  Buckets they reach at their public hostnames. Through the node a pod runs
  on, Traefik's hostPort rewrites such a connection to Traefik's pod
  address before the policy sees it, so the policy also allows Traefik's
  pods by selector, on their ports 8000 and 8443 only (decision 104). The
  same egress applies to a Job's runs (`job-egress`). Two ports of the
  control plane's pods are allowed too: the key API's, 8084 (decision
  168), and the mail API's, 8086 (decision 262), which the platform
  Project's namespace admits from Project namespaces
  (`key-api-from-projects`, `mail-api-from-projects`). Its components port,
  8085 (decision 216), admits the namespace `function-runner` alone
  (`components-from-function-runner`), never a Project's. The nodes' own
  addresses, where the Kubernetes API, kubelet and etcd listen, are left
  out too and allowed on TCP 80 and 443 only (decision 105): the Services
  and Jobs operators list the Nodes on every pass and watch them, so a
  node that joins is left out at once, and a pass that cannot list them
  applies nothing. The `kubernetes` Service's address is rewritten to a
  node's 6443 before the policy sees it, so it is closed with them.
- Every pod of a Service or Job is limited to 300 Mbit/s in each
  direction (decision 122), all its traffic counted, to its Databases and
  from Traefik too. The operators set the annotations
  `kubernetes.io/ingress-bandwidth` and `kubernetes.io/egress-bandwidth`,
  from which the `bandwidth` plugin in k3s's CNI configuration puts a token
  bucket on the pod's interface on the node when the pod starts; it works
  the same under gVisor. Four pods at that limit still fill a 1 Gbit/s
  uplink, and the CNI gives each bucket a burst of 512 MB, so the bandwidth
  agent (`operators/src/bandwidth-agent`, a DaemonSet on the compute
  nodes) looks every second: it sets a new pod's burst to a tenth of a
  second of its limit, and while the node's uplink carries more than 80%
  of its speed in a direction it lowers every customer pod's limit in that
  direction to the fair share. Pods below the share keep their traffic,
  the pods at their limit split the rest equally, never below 10 Mbit/s,
  and all are back at 300 once there is room. The platform's own traffic
  (Database replication, Traefik, Garage) is never limited; the pods give
  way to it. The agent takes the uplink's speed from its interface on
  every pass, or from `UPLINK_MBIT` (set through `platform.sh`) where that
  reports none or more than the line carries; without a speed it only
  sets bursts. A limit follows down from a change of 1% and up from 5%. It runs on the node's
  network as root with NET_ADMIN and no other capability, uses neither the
  Kubernetes API nor a port, and sets every pod back to 300 when it stops.
- One-off jobs are an API call; customers cannot spawn containers from inside
  containers.
- Deleting a Project deletes its namespace and every Resource, Secret and
  Domain in it. Its usage events are kept for billing. An Account can only be
  deleted once it has no Projects left.

## Secrets

- Stored in the control plane's Database, each value encrypted with a
  per-Project data key; data keys are wrapped by one key-encryption key.
  Both layers are AES-256-GCM. The associated data binds a wrapped data key
  to its Project and a value to its Project and name, so copying rows
  between Projects does not make them readable. Each wrapped data key
  records the id of its key-encryption key, so the key-encryption key can be
  rotated by rewrapping the data keys without touching the values.
- The key-encryption key is a Kubernetes Secret in the control plane's
  namespace (`secrets-kek`); k3s secrets encryption at rest is on. It is in
  no backup: without the key, neither the cluster nor a restore of the
  control plane's Database can read any Secret or any Key, and a Key's
  loss makes what the customer encrypted with it unreadable for good. So
  whoever installs a cluster that is kept saves a copy outside it, by hand
  today: an `age`-encrypted file in two places, checked against the
  cluster monthly (`docs/runbooks/recover-control-plane.md`, decision
  179). The dashboard shows the installation's admins a task
  until one of them has saved the key (decision 180): `POST
  /v1/admin/key-encryption-key/copy` returns the key and its SHA-256
  while the task is open, the one route that returns it, and `POST
  …/confirm` closes the task for that key id with the SHA-256, kept with
  who and when in `kek_saved`. A throwaway dev
  cluster's is generated per session and thrown away with it.
- A Secret reaches the containers of the Services and Jobs whose
  definition names it, and no others (decision 170,
  [ADR-0013](docs/adr/0013-a-container-gets-what-its-definition-names.md)).
  A definition has `secrets`, names of its Project's Secrets, each an
  environment variable of that name, and `variables`, its plain settings,
  which the API returns. A container's environment is those and what the
  platform sets; there is no project-wide option. A definition cannot name
  a Secret the Project has not (409), a Secret that a definition names
  cannot be deleted (409, naming them), a name is a Secret or a Variable
  of a definition and not both, and names starting with `OUP_` are the
  platform's (400). At most 256 of each per definition; a Variable's value
  at most 32 KiB, a definition's Variables together 256 KiB. A write that
  names Secrets and the delete of a Secret take the same lock of the
  Project (an advisory lock), so a Secret cannot go between a
  definition's check and its write.
- The control plane writes one Kubernetes `Secret` per Service, Job and
  Function that names Secrets, `svc-<id>-env`, `job-<id>-env` and
  `fn-<id>-env` (decision 216), in the Project's
  namespace, with the values that definition names: right after
  every change through the API (of a Secret, or of a definition's list),
  and again every 30 s on one replica (an
  advisory lock, like the cleanup), so a write that failed, or that came
  before an operator created the namespace, arrives within one pass (the
  API does not wait for its write; a replica runs a Project's API writes
  one after another, so two quick changes land in order; a pass, or a
  write from the other replica, can still cross one, which the next pass
  repairs). It
  alone holds the key-encryption key, so no decrypted value crosses the
  internal API. A definition that names no Secret gets no Kubernetes
  Secret, and its pods wait for none. When a Service or Job is deleted, or
  stops naming any Secret, its Kubernetes Secret is queued for removal in
  the same statement (`env_secret_removals`) and deleted by the next
  write or pass, which tries until it is gone; a write that put one back
  for a definition that has since stopped naming Secrets queues it again.
- Each Service's row carries the version of the Secrets it names: their
  names and update times. The control plane records it after it wrote the
  values; a new Service, and one that names its first Secret, has it with
  that change, since its pods are new anyway. The Services operator
  puts it on the pod template: changing a Secret restarts the Services
  that name it and no other. A Job's runs read their values when they
  start.
- The API takes a value with `PUT …/secrets/{name}` (an environment
  variable name) and never returns it; a value is at most 64 KiB and the
  values a definition names together at most 512 KiB, since they share one
  Kubernetes Secret. `GET …/secrets` says for each Secret which Services
  and Jobs name it (`usedBy`).
- No Kubernetes Secret holds all of a Project's values. `project-secrets`,
  which did until decision 170, was still written for one release, for
  pods of an operator from before; a migration then queued each Project's
  for removal, and for one release every write and pass deletes it again,
  since a replica of the release before writes it once more while the new
  one rolls out (seen on the Incus dev cluster). The limit of 512 KiB for a Project's values together
  went with it; a Project has at most 1000 Secrets instead (409), which
  bounds what it stores in the control plane's Database. An installation is therefore updated through the release
  with decision 170's step 1 first: from an older one, a pod that restarts
  before the new operators have rolled it waits for a Secret that is gone.
- The migration gave every Service and Job that existed the names of all
  Secrets its Project had, so its environment stayed what it was; its
  owner narrows the list.
- `oup service deploy` and `oup job deploy` state the lists with
  `--secret`, `--env` and `--env-file` (`--no-secrets` and `--no-env`
  empty one) and print each name a deploy removes; `--add-secret`,
  `--remove-secret`, `--set-env` and `--unset-env` change one entry. The
  two kinds are refused together for one list, and a deploy without any
  leaves both lists. An env file is `NAME=value` lines; `#` lines are
  skipped, `export ` is dropped and one pair of quotes around a value is
  taken off, and nothing else is read into a value.
- The API returns with each Service and Job `overridden`: those of its
  Secrets and Variables that the platform's own variable for the
  Project's Databases replaces (`DATABASE_URL…`, decision 97).
  `oup secret list` shows who names each Secret.
- The dashboard's Service and Job forms, for a new one and under Change,
  have the Project's Secrets as boxes to tick and the Variables as rows of
  a name and a value; a card says what its containers get, and the Secrets
  table who names each one. A Secret's value still cannot be typed there
  (decision 129).
- The envelope protects copies of the control plane's Database that leave the
  cluster (backups). It does not protect against someone with cluster-admin;
  that is accepted.
## Metering and billing

- Usage events are written to an append-only table in the control plane's
  Database, keyed by Project and Resource, by the control plane's metering
  pass (`src/usage/meter.ts`, decision 114): every completed hour, once its
  last scrapes have settled (5 minutes), becomes one event per Resource and
  unit. The hours it has recorded are listed (`metered_hours`), so it goes
  on where it stopped after a restart or an outage, back to 14 days
  (Prometheus keeps 15), and the billing service rates a month only once
  all its hours are metered. An hour is recorded only when Prometheus and
  Garage answered; one that Prometheus has no samples for waits two hours,
  then is recorded from the rows alone (logged), so it cannot hold back the
  hours after it. A Bucket Garage cannot size counts as empty and is
  logged. Without Prometheus the pass does not run; every install has one
  (decision 124), a single-node dev cluster included.
  A trigger rejects updates, deletes and truncation.
- What a Resource uses now is a different question from what it is billed,
  and the API answers it (`GET /v1/projects/{id}/usage`, decision 124;
  `control-plane/src/usage/live.ts`): every Resource with its instances
  (a Database's instances and PgBouncers, a Service's replicas, a Job's
  runs: their Site, state, restarts and start), and for each instance and
  Resource the CPU of the last two minutes, the memory in use and, for a
  Database, the disk in use, next to what was given; for a Postgres
  server also each of its Databases' own size (decision 206) and its WAL
  (decision 207), so its storage reads as Databases, WAL and the rest
  (Postgres's own databases, temporary files, the filesystem). The pods
  come from Kubernetes, the figures from the same Prometheus as metering:
  CPU from the CPU agent's counter, so it is the count that is billed;
  memory from the pod cgroup's working set; a Database's disk from its
  volume, or from Postgres's own sizes (databases and WAL) where the
  volumes are directories of the node's disk and report that disk's use;
  a Database's own size from Postgres's `pg_database_size` and the WAL
  from `pg_wal`'s size, as CloudNativePG exports them. A Bucket's bytes
  come from Garage. A Function is listed with its requests and CPU
  milliseconds over the last hour, from the runner's counters (decision
  218), and has no instances. When Prometheus does not answer, the instances are
  still listed and the answer says nothing was measured. The dashboard's
  Project page shows it, and `oup usage` prints it as a table
  (#136).
  Events have no foreign keys and carry the Account: the last hours of a
  deleted Resource or Project are still billed. There is at most one event
  per Resource, unit and interval start, so an emitter can retry without
  billing twice.
- Units (GB is 2^30 bytes, as the sizes are); Resources are Databases,
  Buckets, Services, Jobs, Functions and Mail domains; since decision 189 the Postgres server is
  the Resource in place of the Database (kind `postgres_server`; events
  from before stay `database`, under the same id):
  - `cpu_hours_1x`, `cpu_hours_2x`, `cpu_hours_4x` (decisions 195 and
    198): the configured CPU, as the pods of Services and Jobs request it,
    in cores × hours, read like their memory below: each running Service
    pod's CPU request for the minutes it ran, each Job run's for exactly
    the seconds it ran. One unit per CPU burst, each with its own price;
    the unit is the burst the pod was set to, its CPU limit over its
    request (both from its spec, through kube-state-metrics),
    so a Service whose burst changed in an hour has an event in each unit.
    What a pod bursts beyond its request is not billed. From decision 195
    to 198 the unit was `cpu_hours`, every pod bursting 2×; those events
    stay. A Database's
    CPU follows its memory (decision 151) and is in the price of its
    memory, its PgBouncers' 25m (decision 194) too, so it has no CPU event.
    Until decision 195 the unit was `cpu_seconds`, the CPU used, from the
    CPU agent (decision 115); those events stay. The CPU agent still
    counts every pod's CPU exactly, for the Projects' usage and the
    capacity page, and since decision 199 serves each pod's disk use from
    its node's kubelet, for the customer alerts.
  - `postgres_memory_gb_hours` and `postgres_storage_gb_hours` (decision
    200), `postgres_dev_memory_gb_hours` and `postgres_dev_storage_gb_hours`
    for a development server (decision 201): a Postgres server's memory
    and volume size from its row, counted once (its standby, CPU and
    backups are in the price), for the part of the hour it existed, in the
    units of the tier it has when the hour is metered. Until decision 200
    they were `memory_gb_hours` and `storage_gb_hours`; those events stay.
  - `memory_gb_hours`: the configured size of Services and Jobs. A Service's from
    Prometheus: each running pod's memory limit for the minutes it ran,
    so replicas count, and a deleted Service's last hour is not lost (its
    row is gone); a rollout's extra pod counts while it runs, and an old
    pod until it has stopped. A Job's runs
    are too short to sample: each run's memory limit for exactly the
    seconds it ran, from kube-state-metrics' start and completion times.
    The limit, not the request (decision 193, step 2): a Service's request
    is to follow its measured use, its limit stays the configured memory.
    While request equals limit, as now, the amounts are the same.
  - `storage_gb_hours`: the bytes stored in a Bucket as Garage counts
    them when the hour is metered, counted once.
  - `egress_gb`: Traefik's response bytes over the hour per rule. Traefik
    names a rule's service `<namespace>-<IngressRoute>-<hash of the
    rule>`, and the IngressRoute is per Domain and Resource, so the name
    carries the Resource, also of a Route deleted before its hour is
    metered. A Function's rules (`domain-<id>-fn-<id>`) are named the same
    way, their service being the ExternalName Service `function-runner`
    in the Project's namespace, as a Bucket's is `garage-web`.
  - `function_requests` and `function_cpu_ms` (decisions 211 and 218): a
    Function's requests, whatever their outcome, and the 1 ms ticks its
    instances ran through, from the runner's counters
    `oup_function_requests_total` and `oup_function_cpu_ms_total`, one
    series per Function (labels `function` and `project`) and replica,
    `sum by (function, project) (increase(…[1h]))` at the hour's end, so
    a runner's restart is no loss of the counts before it. The Project is
    the Function's row's, or the counters' `project` label for a Function
    deleted since (its row is gone), so its last hour is billed.
  - `mail_recipients` (decisions 244 and 270): the recipients a Mail
    domain's Messages were accepted for in the hour, whatever became of
    them. Each Message's bytes times its recipients are the Mail domain's
    `egress_gb`. Both are written when the Message is accepted, in its
    transaction, beside whose it was (`mail_message_accounts`, kept 30
    days, more than the 14 an hour can wait), so neither deleting the
    Project nor the Mail domain loses them, and no Prometheus is needed.
- The billing service reads an Account's month through the internal API,
  `GET /internal/v1/accounts/{id}/usage?month=YYYY-MM`: quantities summed
  per Project, Resource and unit, with the hours metered so far.
- Unit prices include the copies in the other Sites; the invoice shows what
  the customer configured or stored, not how many copies we keep.
- The unit prices are published on the website's billing page
  (`website/src/content/docs/docs/billing.md`), net and with German VAT,
  with a worked example: a production app at the default sizes (one
  Service replica, a production Postgres server, a small Bucket) costs
  €9.81 net, €11.67 with VAT, in a 730-hour month (decision 223). A
  change of a unit price in the billing service changes that page in the
  same release.
- Connections a Service opens to the internet are not metered or billed
  (Open question 4).
- Payments, invoices and dunning are a separate program, the billing
  service, kept in a private repository with its own image and its own
  Database in the platform Project (#77, #79). It takes the internal API's
  types from `@openupstream/sdk` on npm (#80). It sees Accounts and usage only
  through the control plane's internal API and stops an Account through
  Holds (#78). Everything below is the billing service's.
- Once a month the billing service rates each Account's usage events of the
  month before: units × the unit price, one price per unit for now (#74).
  lexoffice issues the invoice through its API (one per Account, broken
  down per Project), with the invoice number, VAT, PDF and archiving.
- Mollie collects the invoice total from the Account's mandate with a
  recurring payment (card, PayPal or SEPA Direct Debit) (#74, #75). Failed
  payments, and SEPA payments reversed up to 8 weeks later, are retried and
  reminded; an Account that stays unpaid gets a Hold, and is later
  suspended (the rules: Open question 18).
- An Account has a Mollie customer and a mandate before it can create a
  Resource; Projects themselves are free (#65). Until then it has the Hold
  `payment-method` (#78). The mandate comes from a
  first payment on Mollie's hosted checkout, paid by card (also Apple Pay
  and Google Pay), PayPal or Pay by Bank; Pay by Bank yields a SEPA Direct
  Debit mandate on the account it was paid from (#75). The checkout offers
  what is switched on in the Mollie profile, so the profile has exactly
  these methods switched on; another method that yields a mandate is a new
  decision, not just a profile setting. The first payment is €0.01 for
  every method and is refunded as soon as it is paid (#76).

## Backups

- CloudNativePG Barman Cloud Plugin: continuous WAL archiving plus scheduled
  base backups to a bucket on Hetzner Object Storage in Nuremberg (NBG1), a
  location that runs no instance of any Database. Backups are never in the
  same place as either instance, also after a failover.
- A separate Hetzner project with its own credentials, not the cluster's.
- Backups never live on the Garage cluster that holds customer data.
- Encryption is Hetzner's at rest. Barman Cloud has no client-side
  encryption; whether SSE-C works on Hetzner Object Storage is an open
  question.
- Base backups weekly (Sunday 03:00 UTC, the first right after creation)
  and 14 days of point-in-time recovery (decision 200; `backup.schedule`
  and `backup.retention` in the DatabaseConfig). A restore may replay up
  to a week of WAL. A development server (decision 201) has no backups:
  no WAL archiving and no ScheduledBackup; its ObjectStore stays, so the
  backups of a time it was production can still be restored.
- A deleted Database's backups and ObjectStore are kept for the same
  retention window, so it can still be restored into a new Database; then
  the control plane deletes its folder from the bucket (#60).
- Each Database has its own `ObjectStore` with the plugin as its WAL
  archiver, archiving to `s3://<bucket>/<cluster id>/project-<project
  id>/db-<database id>/`. Ids, not names: a new Database under an old name
  never finds the old one's archive. The cluster id, generated once per
  install, does the same across clusters that share the bucket and across
  reinstalls, where the platform Project's Databases keep their fixed ids
  (decision 149). The credentials are a Secret in the Project's namespace.
- A `ScheduledBackup` takes base backups, the first right after creation,
  from the standby when there is one; a development server has none, and
  the operator deletes one left from a time it was production. For a
  Cluster that exists, the operator creates it only once every instance
  pod runs the plugin's sidecar and is ready (it lists them, `list` on
  pods): made while a development server's pods restarted to become
  production, its first backup failed (the plugin not there yet) and the
  next was a week away (Incus dev cluster, 2026-11-30). The Cluster's
  `ContinuousArchiving` condition cannot tell: it stays True after the
  archiver is removed.
- Backups and restores belong to a Postgres server (decision 189): `POST
  …/postgres-servers` with `restoreFrom: {serverId, targetTime?}` (`oup pg
  server restore`) creates a new server, bootstrapped from the source
  server's archive, with a new Database for each the source held at the
  target time, named `<name>-<new server>`, with the source's Postgres
  names, a new owner password each and set up already; the server keeps
  the source's layout and bootstrap name, and its retired names but those
  it brings back. A restore of a Database (below) still works where its
  server held no other Database then, and is refused (409) where it did.
- A restore creates a new Database (new id) in the source's Project whose
  Cluster bootstraps from the source's ObjectStore up to a target time, replaying WAL across timelines,
  so also past a failover. It archives into its own folder; the source's is
  only read (#51). Tested 2026-10-17: restored to the exact last row before
  the target time, across a failover's timeline switch, in about a minute.
- Customers restore through the API: `restoreFrom: {databaseId,
  targetTime?}` on creating a Database, `oup pg restore` (decision 108).
  The source is any Database of the Project, live or deleted within the
  retention window; without a target time the restore replays the whole
  archive. The row keeps the source and the time; the operator renders the
  recovery bootstrap until the cleanup pass sees a ready instance and
  records the restore as finished, then renders the Cluster like any other.
  It must not keep naming the source's ObjectStore: once that is gone (the
  source's retention passed), the Barman Cloud plugin stops every
  reconcile of the Cluster, and a restored Database whose primary died
  stayed without one (dev cluster, 2026-11-10). The
  API checks the time first against the source ObjectStore's recovery
  window: not before its oldest base backup, and at least 5 minutes before
  now or before the source's deletion (CloudNativePG's `archive_timeout`;
  a later time can lie in WAL not archived yet, and Postgres refuses a
  recovery that ends before its target). A restore that could only fail
  is refused instead of left `provisioning`. The cleanup does not purge a
  source while a restore from it is unfinished (for at most a day), so a
  restore accepted just before the source's retention ends still finds its
  archive. The platform's own
  Databases, whose loss stops the API, are restored by runbook:
  `docs/runbooks/recover-control-plane.md` (run 2026-11-29: a
  single-node cluster deleted and recovered on a new VM). They
  have fixed ids, and a restore never goes into its source's id (decision
  51), so each is created again under its id from its folder under the
  lost cluster's id (`operators/scripts/render-platform-recovery.ts`);
  the key-encryption key is put back first.
- Customers' servers come back by themselves after such a loss (decision
  235). Each server's row names the cluster whose folder holds its
  archive (`postgres_servers.archive_cluster_id`): the cleanup pass
  writes its own cluster id there once the server has a ready instance.
  Rows restored into a new cluster name the lost one, and for those the
  Databases operator renders the Cluster under its own id with a recovery
  bootstrap from a second, read-only ObjectStore (`db-<id>-origin`) on
  the lost cluster's folder, to the end of the archive, while the
  server's own ObjectStore archives into the new cluster's folder. When
  an instance is ready the cleanup pass names the new cluster and the
  Cluster is rendered like any other, as after a restore. A development
  server has no archive and starts empty. A server without a base backup
  in the lost folder does not become ready and is never replaced by an
  empty one: an admin decides (`docs/runbooks/recover-control-plane.md`).

## Observability and customer logs

- For us: Prometheus, Alertmanager, Grafana and Loki in the namespace
  `monitoring` (`infra/monitoring`, installed by
  `infra/dev-cluster/monitoring.sh` as a step of every install; decisions
  106 and 124). Without an alert address it sends nothing and needs neither
  the SES key nor the dead man's switch. kube-prometheus-stack
  runs Prometheus and Alertmanager twice, in two compute Sites, so a dead Site is
  alerted on by the other; both Prometheus replicas scrape everything (15
  days, at most 18 GB each) and the two Alertmanagers send each alert once.
  Grafana runs once, reached by port-forward, never through Traefik.
- Scraped beyond the stack's defaults (nodes on all three Sites, kubelet,
  the Kubernetes API, kube-state-metrics): every Database's instances and
  Poolers in any Project's namespace, Garage, Traefik, cert-manager and
  the control plane's Site checks and Service deploy times (`scrape.yaml`,
  decision 177; dashboard in `dashboards/`, loaded by Grafana's sidecar
  from a ConfigMap each). k3s keeps the scheduler, controller manager, proxy and
  etcd inside its own process without their metrics, so those scrapes and
  alerts are off.
- Alerts: the stack's defaults for nodes, disks, the Kubernetes API and
  Prometheus itself, its workload alerts (crash loops, unavailable
  replicas, failed Jobs) for the platform's namespaces only, and ours
  (`rules.yaml`): a Database instance down, a Database without its
  standby, replication lag over a minute, WAL archiving failing for 15
  minutes with nothing archived (counted by failures, as a quiet Database
  piles up few WAL files), a Database volume over 95% full or failing to
  grow (decision 111), Garage
  unhealthy or a storage node down, a certificate expiring within 14 days
  or not ready, a Traefik pod down, and one alert per rule the nodes' Site
  labels break (decision 153), from the control plane's
  `openupstream_site_problem`, with `SiteChecksStale` when no replica
  has read the nodes for five minutes. A customer's crashing Service is not
  ours to be woken for (it is their customer alert, below); their
  Databases are. Alertmanager mails them
  through SES's SMTP interface with the send-only key (password derived by
  `ses-smtp-password.mjs`), and pings the always-firing `Watchdog` to
  healthchecks.io every minute, which mails when the pings stop: a dark
  cluster or a dead Alertmanager is noticed too (decision 107).
- Two kinds of alerts (decision 199,
  [ADR-0017](docs/adr/0017-platform-alerts-and-customer-alerts.md),
  Build order 15). A platform alert is ours to fix and is mailed as
  above: every rule in `rules.yaml` carries `owner: platform`, and the
  stack's defaults count as platform alerts. A customer alert is one only
  the customer can fix (more memory or storage, a higher maximum, a
  settled Hold, their code): `customer-rules.yaml`, labelled `owner:
  customer`, Project namespaces only, each naming its Resource
  (`resource_kind`, `resource_id` from the pod's name), routed by
  Alertmanager to the `"null"` receiver and shown in the Project instead:
  `GET /v1/projects/{id}/alerts` reads Prometheus's alerts API (the
  rendered `summary` and `fix`, and `activeAt`), `oup alerts` prints it,
  and the dashboard's "Alerts" section shows it. Built: a
  running replica whose last stop was for its memory, until the Service
  changes (`ServiceOutOfMemory`, decision 203), a Service's pod above
  90% of its memory for 15
  minutes, a Service restarting more than 3 times in 15 minutes for
  another reason, and a Job whose newest kept run was stopped for its
  memory (until a later run ends otherwise, at most the run pod's 24
  hours), and a Postgres server's storage above 90% that will
  not grow (at its maximum, auto-grow off, or a Hold: the control plane
  serves which on every scrape from the rows), which `DatabaseVolumeFull`
  then leaves out, and a Service's pod or a run above 80% of its 2 GiB
  of disk (`ServiceDiskNearLimit`, `JobRunDiskNearLimit`), as the CPU
  agent reads it from its node's kubelet. A symptom
  with both owners is two rules, one per cause: a Service stopped at its
  configured memory is the customer's, one killed because its node ran
  out of memory ours (`NodeMemoryAbove80Percent`; under gVisor such a
  kill takes the whole sandbox and is not reported as `OOMKilled`).
  Nothing is mailed to customers.
- Events (decision 203,
  [ADR-0019](docs/adr/0019-resource-events.md)): what happened to a
  Project's Services and Jobs stays readable after an alert clears. A
  control-plane pass every 30 s on one replica lists the pods of every
  Project's Resources and records each stop of a Service's or a run's
  container once (`out_of_memory`, `crashed`, `exited` for a Service,
  `evicted` with the kubelet's message) in `resource_events`, kept 30
  days, a Resource's after it is deleted too. A pod being deleted (a
  deploy) is left out, as is a container the kubelet lost with its node
  (reason `Unknown` or `ContainerStatusUnknown`: a node's restart is
  ours, not a crash), and a run that succeeded is no event. `GET
  /v1/projects/{id}/events`, `oup events` and the dashboard's Alerts
  section, below the firing alerts, show them newest first.
- Loki runs in single-binary mode three times, one per Site, the third
  Site included, with its chunks and index in the Garage bucket
  `openupstream.platform-logs` (a dot, so no customer can take the name),
  kept 14 days. Every stream goes to all three and a write needs two
  (replication factor 3, Loki's standard for high availability), so with
  any one Site dark logs keep coming in and stay queryable; the dark
  replica replays its WAL from its node's disk when the Site returns. The
  third Site's Loki is limited to 1 GiB of memory so it cannot crowd out
  etcd there. One known gap: a query started in the first minute of a
  Site failure, before Loki marks the dark replica unhealthy, can hang
  about 15 minutes (until TCP gives up on the dead host); it answers when
  run again, as every later query skips the dark replica. Alloy on every
  node ships the logs of the
  platform's namespaces only, never a Project's (decision 21): the list is
  the same as the workload alerts' (`kube-system`, `monitoring`,
  `traefik`, `cert-manager`, `cnpg-system`, `garage`,
  `openupstream-system`, the platform Project's namespace).
- Tested on the dev cluster (2026-11-10): every scrape target up, among
  them all four Database instances through the Project's NetworkPolicy and
  node-exporter on all three Sites; Loki held the platform's namespaces
  only; a test alert went out through SES and the `Watchdog` reached
  healthchecks.io once a minute (with `repeat_interval` 1 m it came every
  2 m, so it is 50 s). With hetzner-fsn1 powered off, Alertmanager on
  ovh-lim mailed the Database, Garage, Traefik and target alerts and kept
  pinging. Found there: the Loki chart's `global.extraArgs` do not reach
  the single-binary pod, and the first WAL rule (more than 10 files
  waiting) stayed silent through over a thousand failed archive attempts.
  A second run tested what the pull request's review changed: the
  `database-metrics` policy let a pod labelled as Prometheus reach a
  Database instance (9187) and a Pooler (9127) but not the control plane,
  and an unlabelled pod in `monitoring` reach neither; the certificate
  alerts see each Certificate's own namespace, limited to the platform's
  (a customer's custom domain failing because they moved its DNS is theirs
  to see in its status). Two Lokis with replication factor 1 failed the
  Site test: Loki never forgets the last other ring member (it might be a
  partition), so the dark one's streams refused writes, Alloy dropped 20
  minutes of logs and queries failed. With three, one per Site,
  hetzner-fsn1 off for 25 minutes: every minute ingested, nothing dropped,
  pushes and queries answered in 0.15 and 0.23 s, and loki-0 replayed its
  WAL on return; Loki on the third Site used 21 m CPU and 166 MiB.
- For customers: a log stream endpoint that tails the Kubernetes logs API
  (current and previous container). Nothing is retained. Per Service
  (`GET …/services/{id}/logs`, all replicas) and per run (`GET
  …/jobs/{id}/runs/{runId}/logs`), as NDJSON, one `{pod, site, time,
  line, previous}` per line (decision 103). The control plane finds the
  pods by label (`openupstream.io/service-id`, and
  `batch.kubernetes.io/job-name` for a run), reads each container with
  `timestamps=true` (a running one after a restart also its previous log,
  the crash; a crash-looping one only its previous log, the run that
  crashed) and, without `follow`, sends the last `tail` lines of
  all of them sorted by time. With `follow` it lists the pods again every
  5 s: a replica a rollout starts is added, a container that restarted is
  read on from the last line sent (`sinceTime` counts whole seconds, so
  lines of that second are dropped by time), a read of a pod that is gone
  is stopped. A followed stream ends after an hour, when the client goes,
  or once no container is left that can write, so it ends with a run. It
  sends an empty line every 30 s as a heartbeat, and its readers wait on
  Kubernetes rather than queue more than 1000 entries for a slow client;
  an Account has at most 10 open at once per control-plane replica (429
  beyond). `tail=0` reads from now on (`sinceTime`): the Kubernetes client
  drops `tailLines=0`, which then means the whole log. A snapshot keeps at
  most the newest 4 MiB of lines per container.
  `oup service logs` and `oup job logs` print it. A Function's (`GET
  …/functions/{id}/logs`, decision 219) reads the shared runner's pods in
  `function-runner` and keeps only the lines that carry its id, rewritten
  as text; `oup function logs` prints it.

## Decisions

Short form here; longer ADRs go in `docs/adr/` and are linked from their row.

| # | Decision | Alternatives considered | Why |
| --- | --- | --- | --- |
| 1 | (Production starts on VPSs since decision 272.) Dedicated servers for the compute Sites | own hardware, cloud VMs | RAM is the cost driver for always-on Postgres; dedicated RAM is about 3× cheaper than cloud-VM RAM (Hetzner CCX43, 64 GB: €276/month; a 64 GB dedicated server: €59–74). Before revenue: #33 |
| 2 | k3s | Nomad, custom scheduler on Docker hosts | CloudNativePG, cert-manager, Traefik and the gVisor RuntimeClass assume Kubernetes; Postgres failover is the one place where borrowed, tested code matters most |
| 3 | Postgres via CloudNativePG, one instance per Database | shared cluster with database-per-customer, dedicated VM per customer, YugabyteDB | a per-Database instance gives kernel-level isolation and per-Database backup/version/extensions; shared cluster has no per-DB resource limits; Yugabyte is far heavier to run |
| 4 | Async streaming replication | synchronous multi-site | RPO of seconds is acceptable for the target customers; sync replication across 300 km costs every write |
| 5 | Garage for object storage | SeaweedFS, MinIO, reselling Hetzner Object Storage | built for small geo-distributed clusters; MinIO is AGPL and drifting; Hetzner's buckets are single-site and give no replication story |
| 6 | Traefik + cert-manager (Traefik as our own release, not the one bundled with k3s: #72) | Caddy outside the cluster | ships with k3s, routing table maps directly onto IngressRoute CRDs, one proxy instead of two |
| 7 | ~~OpenMeter + Stripe~~, superseded by #18 | Lago, own rating engine | — |
| 8 | No queue product | SQS-like service | `SKIP LOCKED` on the customer's Postgres covers the volume of the target customers and gives transactional enqueue for free |
| 9 | Static sites as a bucket feature | separate product, dropping it | avoids CORS for every SPA+API customer; it is a routing rule on top of storage that exists anyway |
| 10 | CockroachDB, Nomad for DB, Redis, Elastic excluded | — | their licenses forbid offering them as a managed service |
| 11 | AGPL-3.0-only ([ADR-0001](docs/adr/0001-agpl-license.md)) | Apache-2.0 | the business is running this code as a service; AGPL keeps a larger hoster from doing the same without contributing back |
| 12 | Self-managed k3s, no managed Kubernetes | Hetzner managed Kubernetes, Cloudfleet, Syself | Hetzner sells no managed Kubernetes (checked 2026-10-16); third-party control planes add a subprocessor and still leave us the nodes, gVisor and storage |
| 13 | Account → Project → Resources; "tenant" is not a domain term | Account as the isolation unit; environments inside a Project | a Project is the isolation and lifecycle unit (namespace, delete-all), like an Azure resource group; staging and prod are separate Projects |
| 14 | Custom domains need a TXT ownership proof; every Project gets a default hostname | trust the first claim | the routing table is keyed by Domain; without a proof one Account could take another's hostname and certificate |
| 15 | (Since decision 229 an image can be built from a Git repository in the customer's own CI, with our GitHub Action; the platform still builds nothing.) Images from any registry with a pull secret, pinned by digest; no own registry | run a registry, build from source | least to operate; digest pinning makes restarts and failover reschedules run the same image. A registry outage during a Site failure can block restarts (Open question 5) |
| 16 | Egress = HTTP response bytes through Traefik; Service-initiated connections not billed | per-pod byte accounting in the CNI | Traefik already exports per-router byte counters; no CNI gives per-pod internet bytes out of the box, and traffic on the Hetzner and OVH dedicated servers is unmetered |
| 17 | Replicated resources metered in logical units, counted once | bill per copy | the customer sees what they configured or stored; unit prices cover the copies |
| 18 | Usage events in the control plane's Database, ~~hourly rollups to Stripe Billing Meters~~ (rating, invoices and payments: superseded by #74) | OpenMeter self-hosted, OpenMeter Cloud, Lago | self-hosted OpenMeter needs Kafka and ClickHouse, too much for one operator; ~~Stripe already rates and invoices~~ |
| 19 | Each compute Site keeps capacity for every Service of the other | best-effort rescheduling | the product claims geo-redundancy; Database standbys already reserve their RAM |
| 20 | Secrets: envelope encryption in the control plane's Database, rendered into Kubernetes Secrets | OpenBao/Vault | protects backups of the control plane's Database; Vault is too heavy for one operator; cluster-admin compromise is out of scope |
| 21 | Customer logs are a live tail only, nothing retained | Loki with per-Project retention | no customer log data (often personal data) to store, secure and list in the TOMs |
| 22 | madAuth for Member sign-in and API keys | own auth code, Auth0/Cognito | already built (passkeys, OAuth, scoped API keys), self-hosted, no extra subprocessor |
| 23 | Static-site cache headers set at upload; SPA fallback via a Garage routing rule | rewrite headers in Traefik, Traefik errors middleware | Garage only serves per-object `Cache-Control`; its v2 routing rules return `index.html` with status 200, the errors middleware keeps the 404 |
| 24 | (The providers and places changed by decision 272.) Three Sites at three providers: compute at Hetzner Falkenstein and OVHcloud Limburg, third Site (etcd and Garage; since decision 106 also one of three Lokis) at netcup Nuremberg ([ADR-0002](docs/adr/0002-three-sites.md)) | Hetzner FSN1 + NBG1 + HEL1; OVH Limburg + Strasbourg; two Sites without a tie-breaker | Hetzner has no standard dedicated servers in NBG1, and FSN1↔HEL1 is 25 ms / 1,500 km; FSN1↔Limburg is 6 ms / 300 km; with one Site per provider, no single provider outage or API incident costs two etcd votes; with two Sites, losing the larger one stops etcd and Garage |
| 25 | Garage replication factor 3 across three Sites ([ADR-0002](docs/adr/0002-three-sites.md)) | rf=2 across two Sites with a manual switch to `dangerous` mode | Garage has no witness node; writes must survive the loss of one Site, which needs three full copies |
| 26 | One CloudNativePG Cluster per Database with one instance per compute Site; TopoLVM local storage; failback by runbook | replica cluster in NBG1; local-path-provisioner | replica clusters only fail over by hand; inside one k3s cluster the operator fails over automatically; local-path enforces no volume size |
| 27 | Backups via the Barman Cloud Plugin to Hetzner Object Storage in NBG1, a separate Hetzner project; no client-side encryption | in-tree `barmanObjectStore`; a bucket opposite the Home site; archiving to two stores | NBG1 runs no Database instance, so backups never share a location with either instance, even after failover; the in-tree path is removed in CloudNativePG 1.31; one WAL archiver per Cluster; Barman Cloud cannot encrypt client-side |
| 28 | (Since decision 271 admin access is SSH with a key, not Tailscale.) flannel `wireguard-native` over public IPs, host firewall; Tailscale for admin access only | provider private networks (vSwitch, vRack); Tailscale as node mesh | no private network spans three providers; WireGuard encrypts all pod traffic between Sites with no extra component |
| 29 | Demo apps are the acceptance test for v1; ProjectMatch migrates after v1 | ProjectMatch cutover as step 5 | ProjectMatch is a large migration (11 DynamoDB tables to Postgres, SQS, KMS); small demo apps prove each build step sooner |
| 30 | Demo apps: `examples/notes`, `examples/spa-api`, `examples/worker`, plus Umami unmodified from its public registry | ProjectMatch only; third-party apps only | each covers one build step; `notes` doubles as the Site-failover test; Umami proves "any registry" with code we did not write |
| 31 | Customer hostnames on a separate domain on the Public Suffix List; `openupstream.com` for our own services | default hostnames under `openupstream.com` | without the PSL entry, one Project's site could set cookies for every other Project's default hostname (why `vercel.app` and `github.io` exist) |
| 32 | bunny.net DNS for our zones, with its health checks | Hetzner DNS plus our own watcher; Cloudflare | health checks run outside our Sites and outside every hosting provider's API; EU company; about $1/month. DNS-01 for certificates: #69 |
| 33 | (Since decision 272 production starts on three VPSs.) Before revenue: cloud VMs created and destroyed per working session; the target setup (about €150–165/month) from when the demo apps pass or the first customer arrives | dedicated servers from day one | the cluster does not need to run 24/7 while it is being built; hourly billing keeps the cost down |
| 34 | Ingress is active-active: A/AAAA records for both compute Sites, failed Site dropped by DNS health checks | failover IP (Hetzner Floating or Robot IP), BGP anycast, Cloudflare Load Balancing | an IP cannot move between providers; anycast needs a leased /24 (about €150/month); Cloudflare would terminate every customer's TLS in a US company; AWS's own load balancers use the same multi-A pattern |
| 35 | Control plane schema as plain SQL migrations run by node-pg-migrate; `pg` as the Postgres client | own migration runner, Drizzle, Kysely | triggers, partial unique indexes and composite foreign keys are written in SQL anyway; node-pg-migrate adds locking, ordering checks and a CLI on top of `pg`, the standard driver |
| 36 | Invariants enforced in the schema, tested against real Postgres in Docker (testcontainers locally, a service container in CI) | enforce in application code; PGlite in-process | constraints hold for every writer, including future operators and hand-run SQL; the tests exercise the Postgres version we run |
| 37 | Pending custom-domain claims do not reserve a hostname; only verified and default Domains are unique | first claim reserves the hostname | a reservation without proof would let anyone block a hostname they do not own |
| 38 | Usage events have no foreign keys, carry the Account and outlive their Project; one event per Resource, unit and interval start | cascade with the Project; no uniqueness | usage between the last rollup and a deletion must still be billed; append-only rows cannot be corrected, so a retried emit must not create a second one |
| 39 | Secrets: AES-256-GCM for both layers, associated data binding values to Project and name, KEK id stored per data key | one KEK-encrypted value per Secret; libsodium | `node:crypto` only; the binding stops copied rows from decrypting elsewhere; the id allows KEK rotation by rewrapping |
| 40 | CRD types generated with json-schema-to-typescript from upstream CRDs vendored in `operators/crds`; generated code not checked in | hand-written types; generated code checked in; `@kubernetes-models` classes | field names and enums come from the version we run, and typos fail the typecheck; types only, no runtime dependency; an upgrade is reviewed as a CRD diff, not thousands of generated lines |
| 41 | ~~No Kubernetes client library until the reconcile loop~~, resolved by #47 | `@kubernetes/client-node` now | the first part of each operator is pure functions returning plain objects; the client is picked when there is a cluster to test it against |
| 42 | Kubernetes objects named by id (`project-<project id>`, `db-<database id>`); names only in labels | names in object names; a Service named after the Database as an alias | Project names are only unique per Account and can change; CloudNativePG caps Cluster names at 50 characters; a new Database under an old name must not reuse the old backup folder |
| 43 | (Since decision 201 a development server has one Pooler instance.) PgBouncer in transaction mode with `max_prepared_statements`, one Pooler instance per compute Site | session mode; a single Pooler instance | pooling only saves connections in transaction mode, which matters at a 256 MB floor; one instance per Site keeps the Pooler up when a Site fails |
| 44 | Primary placed in the Home site by a preferred node affinity; required anti-affinity on the zone places the standby | per-instance placement (CloudNativePG has none); a switchover after creation | CloudNativePG creates the primary first, so the preference decides where it lands |
| 45 | The third Site's taint is `openupstream.io/quorum-only=true:NoSchedule` (named `third-site` until decision 153); customer workloads never tolerate it and require a compute Site | node affinity alone | either one alone keeps customer pods off the third Site; both guard against a mistake in the other |
| 46 | A dark Site is handled fast: `node-monitor-grace-period` 20 s, default not-ready and unreachable tolerations 30 s, CoreDNS and the CloudNativePG operator twice with a hard spread over the compute Sites (`nodeTaintsPolicy: Honor`, `matchLabelKeys: [pod-template-hash]`); the Barman Cloud Plugin once | Kubernetes defaults (50 s, 300 s, one replica each); replicas only | measured on the dev cluster: with the defaults writes stopped for 10 minutes, because DNS and the operator were in the dark Site until their eviction; with replicas and 30 s, 106 s; with 20 s as well, 88 s. Cost: a Site unreachable for more than 20 s counts as failed |
| 47 | `@kubernetes/client-node` (2.x), server-side apply under the field manager `openupstream-operators`, behind a two-method `Kube` interface | own client on `fetch`; kubernetes-fluent-client | the official client, with apply, watch and informers; the interface keeps it out of the reconcile logic and its exceptions at the boundary |
| 48 | The Database reconcile pass only creates and updates; deleting a Database's objects is an explicit step of the control plane's delete, and the operator's RBAC has no delete | delete objects without a row; delete unless the listing is empty | deleting a Cluster deletes its volumes; a wrong or empty listing must never delete a running Database |
| 49 | The operators get their rows from an internal control plane API | a read-only role on the control plane's Database | the schema stays private to the control plane |
| 50 | PgBouncer drops connections to a dead primary: TCP keepalives (10 s idle, 3 probes 5 s apart), `tcp_user_timeout` 10 s, `server_connect_timeout` 5 s | PgBouncer's defaults | a primary in a dark Site sends no TCP reset; with the defaults PgBouncer kept its connections until `server_idle_timeout` and writes stalled 3 minutes past the promotion |
| 51 | (Since decision 235 a server lost with its cluster is created again under its own id, from that cluster's folder.) (Since decision 189 a restore is a new Postgres server from a server's archive.) A restore is a new Database bootstrapped from the source's ObjectStore at a target time; never in place | restore into the existing Database | CloudNativePG bootstraps a Cluster only when it is created; the new id gives the restore its own archive folder, so the source's history stays intact |
| 52 | Development cluster: three Hetzner Cloud VMs per working session (fsn1; hel1 standing in for Limburg; nbg1 for the third Site) from shell scripts on the hcloud CLI in `infra/dev-cluster-hetzner`, the platform installed onto them by `infra/dev-cluster` (decision 112); Databases on TopoLVM on a Hetzner Cloud Volume per compute VM (decision 109; local-path before it) | Terraform; TopoLVM on cloud volumes | no state to keep for a cluster that lives a few hours (#33); nodes carry the real Site names, so manifests apply unchanged |
| 53 | The operators authenticate to the control plane's internal API with their ServiceAccount token for the audience `openupstream-control-plane`, checked by a TokenReview; only listed ServiceAccounts are answered, per route since #78 | a shared static token in a Secret; NetworkPolicy only | no secret of our own to create or rotate; the audience check keeps every other ServiceAccount token in the cluster, which is valid for the API server, from working |
| 54 | (Since decision 178 the Databases, Services and Jobs operators are also woken by a long-poll with LISTEN/NOTIFY, the alternative left out here; the pass stays.) The Databases operator makes a full pass every 30 s | a long-poll that returns early when a row changes (LISTEN/NOTIFY) | level-triggered and simple: every restart and missed change heals within one interval; a new Database waits up to 30 s |
| 55 | Images are built by GitHub Actions and published to GHCR as public packages, tagged with the commit; clusters pin them by digest | building locally and importing into k3s; private packages with a pull secret | no registry to run; the code is public anyway; pinning by digest makes every node run the same image |
| 56 | The control plane's Database belongs to a fixed platform Account and Project; the bootstrap creates it once, the control plane seeds its rows, the operator reconciles it from then on. The control plane runs in that Project's namespace | a separate Cluster outside the operator | one way to run Postgres, also for our own state; a pod can only read a Secret of its own namespace, and CloudNativePG creates the connection Secret next to the Cluster |
| 57 | The control plane applies migrations at startup | an init container; a Job per release | node-pg-migrate locks, so with two replicas exactly one migrates; nothing else to deploy |
| 58 | Deleting a Project or Database marks its row (`deleted_at`); a cleanup loop in the control plane removes the Kubernetes objects, retries until they are gone and only then removes the row. Names are unique among live rows only | delete the objects in the request, then the row; delete the row, then the objects | no orphaned Cluster keeps running and no Database is recreated empty by the operator when one step fails; a deleted name can be used again at once |
| 59 | ~~madAuth JWTs verified against madAuth's JWKS with `jose`; the subject maps to Members, possibly of several Accounts. Dev cluster and tests trust a local key (`control-plane/scripts/dev-token.mjs`)~~, superseded by #64 | token introspection at madAuth per request | no call to madAuth per request; works the same for sessions and API keys; madAuth is not deployed yet |
| 60 | A deleted Database's backups are kept for the backup retention window, then deleted with its ObjectStore | delete them with the Database; keep them until Open question 7 is settled | an accidental delete can be undone by a restore within the window; nothing is kept forever |
| 61 | Public API on Hono with zod validation: Projects and Databases first; a Database's state is read live from its Cluster; Databases are reachable inside the cluster only and the password is never returned | Fastify; plain `node:http`; the operator reporting state back; credentials through the API; external access now | small and typed; state is always current; external access is a step of its own (decision 126, Open question 13) |
| 62 | (Since decision 138 the first Member is the Account's owner, and others join by invitation, decision 142.) A signed-in madAuth user creates an Account with `POST /v1/accounts` and becomes its first Member; a user may have several | creating it on the first API call; madAuth's `user.signed_up` webhook | explicit and repeatable, no webhook to lose (madAuth does not retry), no stray Accounts from sign-ins; the dashboard calls it on first visit |
| 63 | madAuth runs as its published image on a Postgres Database of the platform Project, two replicas; a sidecar from the control plane's image serves it the API key scopes and receives its webhooks on 127.0.0.1 | embedding madAuth in an own Node service; the image with SQLite (one replica); in-cluster TLS; changing madAuth to allow in-cluster http | no madAuth code in openupstream to build and patch; the users are in a Database with failover and backups like any other; madAuth only calls https or localhost, and the sidecar ships with the API it describes |
| 64 | (Since decision 141 a key also never does more than its Member's role or grants allow, and never manages the Account.) madAuth session tokens (ES256, `typ: madauth-session+jwt`, no audience) verified against its JWKS; API keys checked with madAuth (`/auth/api-keys/verify`), cached for a minute; scopes `openupstream:read` (GET) and `openupstream:write` (everything) | per-resource scopes; one full-access scope | madAuth has no audience and no OAuth flows; its API keys are opaque; two scopes allow read-only keys now and finer scopes later without breaking existing keys |
| 65 | Anyone may sign up; an Account needs a payment method (card or SEPA, and PayPal since #75; a Mollie mandate since #74, first decided as Stripe) before it creates its first Resource; enforced with a Hold since #78 | an allow-list or invitations; free limits per Account until billing exists | no hand-picking of customers, and no unpaid resources: memory is reserved from the first Database on. Self-hosted installations will need other rules (Open question 16). "Anyone may sign up" is suspended on the hosted service until it can invoice (#86) |
| 66 | (To be replaced by Mail once it is live, decision 240.) madAuth's e-mails (sign-up, password reset) are sent through Amazon SES in an EU region, by the madAuth sidecar | an EU provider (Scaleway TEM, Brevo) | the maintainer already has it set up; the addresses stay in the EU region; AWS becomes a subprocessor. This is a US company, which decision 34 avoided for ingress: there Cloudflare would see every customer's traffic, here SES sees only a Member's address and the sign-in e-mails we send, never a Project's data; an EU provider remains a drop-in replacement in the sidecar |
| 67 | (The hosted service's host is `console.openupstream.com` since decision 123; `openupstream.com` is the welcome page.) Our own hostnames: dashboard and madAuth at `openupstream.com` (madAuth under `/auth/*` and `/.well-known/*`), the API at `api.openupstream.com` (under `/api` of the same host since #120) | dashboard at `app.openupstream.com`; everything on one host | madAuth must be on the same site as the dashboard; the API on its own host keeps its routes and limits apart, and the session cookie (Domain `openupstream.com`) reaches both |
| 68 | The customer domain is `openupstream.app`: Projects' default hostnames and `<bucket>.s3.openupstream.app`, on the Public Suffix List | `openupstream.dev`; deciding later | short and clearly ours; `.app` is HTTPS-only (HSTS preloaded), like everything we serve |
| 69 | cert-manager solves DNS-01 on bunny.net with a community webhook (`aardbol/cert-manager-webhook-bunny`, chart 1.4.2, image v1.4.1 by digest, reviewed 2026-10-18; it may read one Secret); HTTP-01 for custom domains | an own webhook; delegating `_acme-challenge` to acme-dns | wildcards (Buckets) need DNS-01; the webhook exists, so no code of ours; the bunny.net API key it needs is a Secret in cert-manager's namespace only |
| 70 | DNS, certificates and e-mail are tested on the dev cluster through a dev subdomain delegated to bunny.net, Let's Encrypt staging and SES test mails | testing with a local CA and `/etc/hosts` first | the same path as production from the first session; staging keeps Let's Encrypt's rate limits out of the way |
| 71 | A Project's default hostname is `<project>-<random>.openupstream.app`, the suffix chosen once when the Project is created and kept when it is renamed | `<project>-<account>`; `<project>.<account>` | Project names are only unique per Account; a random suffix needs no unique Account names, leaks no Account name and survives renames |
| 72 | Traefik is our own Helm release (official chart, pinned, image by digest); k3s's bundled Traefik stays disabled | k3s's bundled Traefik with a HelmChartConfig | upgrades on our schedule, not with k3s; we control its CRDs and values. Keeps decision 6's choice of Traefik |
| 73 | Traefik as a DaemonSet on the compute nodes with hostPorts 80/443 (pods listen on 8000/8443, non-root, no added capabilities), no load balancer; platform routes dial with a 1 s timeout and retry on another pod | `hostNetwork`; a cloud or MetalLB load balancer | the nodes' own addresses are what bunny.net checks and hands out (#34); hostPorts keep the client address and need no root; the short dial timeout keeps a dark Site's pods from stalling requests through the other Site |
| 74 | Billing: the billing service (the control plane until #77) rates usage once a month (usage events × one price per unit), lexoffice issues the invoice through its API, Mollie collects it through the Account's mandate (card, PayPal or SEPA, #75); failed payments, reminders and suspension are ours | Stripe Billing Meters, invoices and payments (#18, #65); invoice PDFs of our own; sevDesk | Mollie is an EU company the maintainer already runs for ProjectMatch, and lexoffice is the maintainer's bookkeeping, so invoices are compliant (numbering, VAT, archiving) and land there. With lexoffice issuing the invoices, Stripe would only add rating (one sum per unit at one price) and dunning (a short state machine); no US payment processor. Supersedes the Stripe parts of #18 and #65 |
| 75 | A mandate is created by a first payment on Mollie's hosted checkout with card (incl. Apple Pay and Google Pay), PayPal or Pay by Bank (which yields a SEPA Direct Debit mandate); the Mollie profile has these and SEPA Direct Debit switched on | an IBAN form of our own with Mollie's Mandates API; also iDEAL, Bancontact and EPS; one-off methods (Klarna, bank transfer) | Mollie charges these three later without the customer, and between them they cover nearly every customer in Germany and the EU. No IBAN handling and no SEPA mandate text of our own: the customer consents at their bank, card issuer or PayPal. More methods that yield a mandate (iDEAL, Bancontact, EPS) are a profile setting away, recorded here first |
| 76 | The first payment that creates the mandate is €0.01 for every method, refunded through Mollie's Refunds API as soon as it is paid | €0 for cards where Mollie allows it; keeping the €0.01; a first month in advance | one amount and one flow for card, PayPal and Pay by Bank; the customer is charged nothing for adding a payment method; usage-based pricing has nothing to charge in advance. Costs a transaction fee per added payment method |
| 77 | Payments, invoices and dunning live in a private billing service: its own repository, image and Database in the platform Project. The open repository keeps Accounts, Members, usage events and Holds | billing in the open repository, switched off with a setting | someone who runs openupstream needs the hosting code, not how we take payments; the Mollie and lexoffice keys never reach the open control plane; the seam (#78) is generic, so others can plug in their own rules. Costs a second repository, CI and a private image the cluster needs a pull Secret for; customers can read how their usage is measured, not how it becomes an invoice |
| 78 | An Account's Holds stop it from creating Resources (402, the Holds listed; they also show in the Account). New Accounts start with the Holds in `NEW_ACCOUNT_HOLDS`, none by default. The billing service reads Accounts and places and lifts Holds through the internal API, allowed only for the ServiceAccounts in `BILLING_CALLERS` | one "may create Resources" flag; asking the billing service on every create | independent reasons (no payment method, unpaid) add up without their setters knowing of each other; creating a Resource never waits for the billing service; with no Holds configured there is no gate. Existing Resources keep running; suspending them is dunning (Open question 18) |
| 79 | The billing service's Database is a third fixed platform Database (`PLATFORM.billingDatabase`, id …0005), seeded by the control plane only when `BILLING_CALLERS` is set | the billing service creating its own Database through a new internal API route | failover and backups like the other platform Databases, no new route or permission; installations without a billing service get no Database for it |
| 80 | (Since decision 238 a release needs no approval click, and our GitHub App may create the tags too.) `@openupstream/sdk` and `@openupstream/cli` (`oup`) are published to npm by GitHub Actions workflows on `sdk-v<version>` and `cli-v<version>` tags, with npm trusted publishing (OIDC) and provenance; the billing service depends on the SDK for the internal API's types. Only admins may create those tags (tag rulesets); the jobs run in the GitHub Environment `npm-release`, which needs a maintainer's approval, and npm trusts only each package's workflow in that environment; every action is pinned to a commit SHA. The CLI is installed with the SDK from npm, so an SDK release comes first when the CLI needs a newer one; the CLI workflow checks that version is on npm and that the packed CLI installs and runs | the billing service keeping its own copy of the types; a long-lived npm token in a repository secret; npm's staged publishing, approved on npmjs.com; bundling the SDK into the CLI (one package, no SDK release first) | one definition of the contract between the two repositories; publishing needs no secret, every version can be traced to its commit, and a release needs an admin's tag and an approval click on GitHub. Both packages were meant for customers anyway; `npm i -g @openupstream/cli` is how `oup` is installed. Costs: a CLI change that needs an SDK change takes two releases |
| 81 | (Since decision 165 the key is also an owner of its bucket, for CORS rules.) Every Bucket has a Garage key of its own, created with it, that may read and write that Bucket and no other; the API shows it with the Bucket (Garage keeps the secret) | keys per Project with permissions the customer chooses (read-only, several Buckets); one key per Project for all its Buckets | the simplest model that is still least privilege: a leaked key exposes one Bucket, and a Service can later get exactly the keys of the Buckets it uses. Keys of their own, read-only keys or one key for several Buckets are a later addition |
| 82 | A Bucket is created in Garage while the API request waits, and its row recorded only after that; deleting marks the row and the cleanup removes key, objects and bucket, keeping nothing. Buckets are reached at `https://<bucket>.s3.<customer domain>` through Traefik with one wildcard certificate | a row first and a reconcile loop, as for Databases; a retention window for deleted Buckets; the S3 endpoint only inside the cluster | a 201 means the Bucket can be used at once, with no state to poll and no second loop; Garage being down is a 503 the client can retry. Deleting is what the customer asked for, and keeping objects would mean billing for storage they deleted. A process that dies between Garage and the insert leaves an empty Garage bucket whose name stays taken |
| 83 | Garage runs from our own manifests: a StatefulSet with one node per Site, Kubernetes discovery with its CustomResourceDefinition installed by us, the layout assigned once by the setup script | Garage's Helm chart (not published to a chart repository, only in Garage's git repository); letting Garage create its CustomResourceDefinition; connecting nodes by hand | a hundred lines of YAML we can read in one go, like the rest of `infra/`; Garage only needs rights on its own GarageNode objects, not to create any CustomResourceDefinition; nodes find each other again after restarts without a script |
| 84 | Static sites: Garage's website endpoint behind Traefik. The control plane sets a Bucket's website settings (index, SPA fallback) in Garage when a Route is created; a Routes operator applies an IngressRoute per Domain (since decision 114: per Domain and Resource) with per-Route Middlewares (Host header = Bucket name, prefix stripped) and an ExternalName Service to Garage, and deletes its objects the routing table no longer has; default Domains share one wildcard certificate in Traefik's default TLS store; SPA fallback is per Bucket, so Routes to one Bucket must agree | the control plane writing the Traefik objects itself; keeping the prefix in object keys; SPA fallback in Traefik's errors middleware; a certificate per default Domain | the operator pattern of the Databases, with Garage's admin token staying in the control plane only; one site mounts at any prefix; Garage already has the routing rule; a wildcard needs no issuance per Project. Contradicts the earlier plan of an operator writing Garage's website settings. Traefik must allow ExternalName Services, which only the Routes operator creates |
| 85 | (Since decision 132 one Project named in the configuration may claim the waitlist's host.) Custom domains: a claim gets a random token, published by the Account as TXT at `_openupstream.<domain>` and looked up when it calls verify, once, through the cluster's resolver; hostnames under the customer and platform domains, or verified by another Project, cannot be claimed; the Routes operator gives a verified custom domain with Routes a cert-manager Certificate (HTTP-01, selected by label on the existing ClusterIssuers) and deletes it with the Domain, its Secret garbage-collected through cert-manager's owner references | the control plane polling pending claims; re-checking the TXT record periodically; a separate HTTP-01 ClusterIssuer; DNS-01 by CNAME-delegating `_acme-challenge` to us | verification while the request waits, like Buckets, gives the Account its answer at once; a removed record does not take a site down, the claim is what was proven; one issuer per environment keeps the platform's and customers' certificates on the same account; HTTP-01 needs nothing from the customer beyond the CNAME the traffic needs anyway. Traefik's Ingress provider is enabled, limited to cert-manager's solver Ingresses, and its port-80 redirect drops to the lowest priority |
| 86 | (Since decision 215 the waitlist's form is a page of the website and the control plane's waitlist is under `/waitlist` of the platform domain; before, it had a host of its own since decision 123.) Until a company exists and the hosted service can invoice ("Gate before the first invoice"), its sign-up is closed and `openupstream.com` serves a waitlist. This suspends decision 65's "anyone may sign up" there, not its payment-method gate; sign-up opens again (`SIGNUP=open`) once the gate is passed, and the waitlist is mailed once and deleted. Closed by the madAuth sidecar answering `user.signing_up` (`SIGNUP=closed`, `SIGNUP_ALLOW` for us), open by default. The waitlist: a page served by the control plane on its own port, its addresses in a table of the control plane's Database, double opt-in with a token link per e-mail, mailed through SES with madAuth's send-only key, a removal link in every e-mail, unconfirmed addresses deleted after 48 hours, at most one e-mail per address an hour, Traefik's per-IP limit on the form; English, with a consent text, privacy notice and an Impressum the operator sets | open sign-up with every new Account held (`NEW_ACCOUNT_HOLDS`); invitations only; a static page in a Bucket through the routing table, or an nginx container, posting to the API; single opt-in; a mailing-list provider | no Accounts to clean up or disappoint, and nobody signs up for something they cannot use; madAuth has no switch of its own, and the webhook covers every sign-up method, OAuth included. The page needs no dashboard, no CORS and no second image; a Bucket would need a Domain at `openupstream.com` in the platform Project. Double opt-in and a removal link are what German law (UWG § 7, Art. 7 GDPR) expects as proof of consent; no list provider means no further subprocessor. Self-hosters keep open sign-up without setting anything |
| 87 | `oup login` uses madAuth's device authorization grant (RFC 8628, madAuth 0.7) as the public client `oup CLI`, asking for `openid email offline_access`; the control plane accepts madAuth access tokens (`at+jwt`, `aud` = `CLI_CLIENT_ID`) with a session's rights and tells the CLI the issuer and client ID at `GET /v1/login`; the refresh token is kept in `~/.config/openupstream/credentials.json` (mode 600) and each new one stored before use; `OUP_API_KEY` for CI | authorization code with PKCE and a loopback redirect; both flows; e-mail and password in the terminal turned into an API key; pasting an API key | the flow RFC 8628 wrote for command-line tools, as `gh auth login` and `az login` use: it works over SSH, in containers and on headless machines, with every sign-in method, passkeys included; `verification_uri_complete` makes it one click when a browser is at hand, so a loopback flow would add code for no gain; a password in the terminal would leave out passkey users. madAuth refuses clients without `deviceFlow`, and only an admin with a fresh sign-in registers one |
| 88 | `oup site deploy` makes the Bucket mirror the directory: changed files only (MD5 against the ETag), `index.html` files after the rest, then stale objects deleted (`--keep` to leave them); cache headers and content types from the file name | upload only, never delete | a deploy should leave exactly the build behind, or deleted pages stay reachable; uploading the index last keeps a client from loading an index whose assets are not there yet; hashed assets of the previous build go with it, so a page open from before the deploy may miss a lazily loaded chunk; `--keep` is for sites that need that |
| 89 | (To be changed by decision 173: a Database's pods get policies of their own.) Every Project namespace gets one NetworkPolicy, `project-isolation`: ingress from the Project's own pods, Traefik's namespace and `cnpg-system`, nothing else; egress open. The operators apply it right after the namespace; the platform namespace's exception for the operators (port 8081) is a static policy next to the control plane | a policy per Database and per Service; a deny-all policy plus one allow policy per source; Calico instead of k3s's built-in policy controller | one object that every operator applies identically under the shared field manager, so whichever operator creates the namespace isolates it before anything runs there; same-namespace traffic is what a Project needs inside (Services to Poolers, CloudNativePG replication); k3s enforces it without another CNI. Egress for customer containers is decided with the Services operator |
| 90 | gVisor is installed by a script on each compute node before k3s starts (`infra/gvisor/install.sh`): a pinned release whose archive is checked against a SHA-512 in the script, and a containerd config template that extends k3s's base with the handler `runsc`. The RuntimeClass `gvisor` selects nodes labelled `openupstream.io/gvisor=true` | gVisor's apt repository; a privileged DaemonSet that installs runsc on the nodes | a node setup step like k3s itself, with nothing privileged left running in the cluster; the pin makes every node run the same sandbox, and an upgrade is a reviewed change of two lines; the apt repository serves whatever is newest. The label keeps gVisor pods off a node without runsc, where they would never start |
| 91 | The control plane writes the Kubernetes Secret ~~`project-secrets` per Project~~ (since decision 170 one per Service and Job) itself, after each change and in a 30 s pass; no Secrets operator. The public API: `GET …/secrets` (names), `PUT …/secrets/{name}` `{value}`, `DELETE …/secrets/{name}`; ~~every Service of the Project gets all of them~~ (to be replaced by decision 170: a definition names the Secrets it reads) | a Secrets operator fed decrypted values by an internal API route (the earlier plan of decision 20); per-Service selection of Secrets | the control plane alone holds the key-encryption key, so plaintext never travels between processes and no operator can read every Project's Secrets; it needs `create` and `patch` on Secrets cluster-wide, which a Secrets operator would have needed as well. Project-wide Secrets match how they are described to customers; selecting per Service can come later without changing the API |
| 92 | Services API: a Service is a row, created, changed (`PATCH`) and redeployed (`POST …/deploy`) through the API, its state read from its Deployment. The control plane resolves the tag to a digest at the registry while the request waits, over https and never at a private address; pull credentials are per Service, sealed with the Project's data key, and rendered into one dockerconfigjson Secret per Project keyed by repository | Deployments as immutable records with history and rollback; the operator resolving tags on its pass; named registry credentials shared by Services; a pull Secret per Service | the pattern of Buckets: a 201 means the image exists and can be pulled, and a bad tag or credentials is an answer, not a state to poll; the operator never needs credentials or the internet. One Secret per Project lives and dies with the namespace and needs no pruning by the control plane; kubelet's prefix match keeps credentials per repository. Rollback is a `PATCH` back to a digest (`image@sha256:…`) |
| 93 | A Services operator (`OPERATOR=services`, own ServiceAccount) applies per Service a Deployment (gVisor, image by digest, requests = limits (since decision 192 a CPU limit of twice the request), no ServiceAccount token, `envFrom` ~~`project-secrets`~~ (since decision 170 the Service's own Secret, when it names one) required, Secrets version on the pod template) and a Kubernetes Service, plus per Project the NetworkPolicy `service-egress`, and deletes what no row wants. Routes to a Service keep the path, dial with a 1 s timeout and retry GET and HEAD only | extending the Routes operator; `optional` Secrets; stripping the prefix as for Buckets; egress left open | each operator keeps only the rights it needs and one concern per pass; a pod that waited for its Secrets never runs without them; apps behind `/api` usually expect their full path; customer code must not reach Garage's admin API, the control plane or other Projects from inside the cluster, so only the internet and its own namespace are open |
| 94 | `oup` acts on the Project linked to the directory (`oup link` writes its id to `.openupstream.json`, found upwards like `.git`; `--project` or `OUP_PROJECT` override; `oup project create <name> --link` makes and links one, in the caller's only Account unless `--account` names another); `oup service deploy` is one idempotent command (create, else change what differs, else deploy the tag again; always resolves the tag, then waits until running); Secret values and registry passwords come from stdin only | `--project` on every command; separate create/update/redeploy verbs mirroring the API; `NAME=value` arguments | the directory is where the code of one Project lives, as with Vercel or Railway, and the id survives renames; the same deploy line works for the first and every later deploy, locally and in CI; arguments end up in shell history and the process list |
| 95 | Jobs ([ADR-0003](docs/adr/0003-jobs.md)): one `…/jobs` resource (image pinned at deploy, command, args, resources, timeout, optional `schedule` and `timeZone`); a schedule makes it a Cron job, `POST …/jobs/{id}/runs` (args, env) starts a One-off job. The control plane creates that Kubernetes Job while the request waits, as a copy of the `jobTemplate` of the Job's CronJob, which the Jobs operator applies (suspended without a schedule). Runs are read from Kubernetes only, kept 24 h. No retries, no overlap, timeout default 1 h, at most 24 h, UTC unless a time zone is given | a One-off job running a Service's image with another command (Render, Heroku); self-contained runs that carry their image; the operator creating runs from rows; run rows in the control plane; the pod template in the sdk; Kubernetes' defaults, or retries and overlap per Job | runs start in seconds and from the pinned digest, without a registry call; the pod rules are written once, in the operator, and deleting a Job deletes its runs by garbage collection; no table to keep in step with Kubernetes. Costs: a run is refused for up to one operator pass after a change, no history beyond a day, and the control plane may create and delete Jobs in every Project namespace |
| 96 | `oup job` is one group for Jobs and their runs: `oup job deploy` is idempotent like `oup service deploy` (the command after `--` or `--no-command`, `--schedule` or `--no-schedule`, waits until ready); `oup job run` starts a One-off job (args after `--`, `--env NAME=value`) and waits for its outcome, exiting 1 when it failed, unless `--no-wait`; `oup job runs`, `stop`, `list`, `show`, `delete` | `oup cron` and `oup run` as two commands (the earlier plan); `oup job run` returning at once with `--wait` to opt in | one noun, as in the API and the glossary, for a Job that is scheduled and started by hand alike; a CI step that runs a migration fails when the migration does, without a flag to remember |
| 97 | (Replaced by decision 173: a definition names the Databases it reaches; the URLs' names and how the password reaches them stay.) Every Service and Job gets `DATABASE_URL_<NAME>` per live Database of its Project and the oldest one's as `DATABASE_URL`, built by Kubernetes from a `secretKeyRef` to CloudNativePG's `db-<id>-app` Secret; the Databases are part of the spec version | binding Databases to Services and Jobs explicitly (as Render and Railway reference them); the user copying a URL into a Secret (as `fly postgres attach` writes one); the control plane writing the URL into `project-secrets` | Heroku's model: no API or CLI field, nothing to bind before the first deploy, and the right default for one Database per Project; the password never leaves the namespace or passes through the control plane, which never sees it; a Project's pods can already reach all its Databases (decision 89), so a binding would add no isolation. Explicit binding can come later as a filter |
| 98 | A Service's `port` is optional: without one it is a worker, with no Kubernetes Service and no readiness probe, and no Route may serve it (refused on the Route, and a trigger refuses removing a routed Service's port); `oup service deploy` needs `--no-port` for one | workers as a mode of their own; keeping the port required and having workers serve a health endpoint | Render's background workers, Heroku's worker dynos and Fly processes without services work the same way; ProjectMatch's SQS consumers become such workers; a fake listener would make readiness mean nothing; `--no-port` keeps a forgotten `--port` from silently making a worker |
| 99 | The demo apps (#30) are one npm workspace, `examples/`, a folder per app on plain `node:http` and `pg` (and the AWS SDK's S3 client for a Bucket, decision 100), built by the Images workflow from one Dockerfile (`APP` build argument) into `ghcr.io/openupstream/example-<app>`, public | a repository of their own; one image for all apps; a web framework | they change with the platform in the same PR and are built for the commit under test; the workspace puts their tests under the repo's CI; one image per app keeps each deploy line the customer's (`oup service deploy notes --image …/example-notes`); a framework would hide what the platform needs from a container |
| 100 | The demo app `spa-api` is a single-page app in one Bucket at `/` with SPA fallback and a Service at `/api` on the same hostname that keeps uploaded files (up to 1 MiB) in a second Bucket over S3, with the AWS SDK's S3 client. The Service reads the Bucket's access from four Secrets (`BUCKET_ENDPOINT`, `BUCKET_REGION`, `BUCKET_ACCESS_KEY_ID`, `BUCKET_SECRET_ACCESS_KEY`) copied from what the API shows for the Bucket; downloads are `attachment` with CSP `sandbox`, so an uploaded page never runs on the app's origin | a stateless API; the browser uploading straight to the Bucket with presigned URLs | step 2 is object storage as well as static sites, and ProjectMatch's five S3 buckets are reached from its code; proxying through the Service needs no CORS on Garage; copying the key by hand is what a customer does today and shows what binding Buckets like Databases (decision 97) would save (Open question 19) |
| 101 | Node.js 24 everywhere (`.nvmrc`, `engines`, CI, the images); the control plane's tests start one Postgres server per run in a node:test global setup (`--test-global-setup`), each test file still creating and dropping its own database on it | staying on Node 22 with a wrapper script that starts the container and then runs `node --test`; testcontainers' reuse mode | a container per test file, about 21 starting at once, failed 3 of 15 local runs under Docker load; global setup is node:test's own hook and exists from Node 24.0 on; reuse locks only within one process, so the parallel test files would still race, and the container outlives the run. Node 24 is the active LTS, and the images run what the tests run. Costs: contributors need Node 24, and the hook is still Stability 1.0, so it may change in a minor release |
| 102 | The demo app `worker` is one image with three commands on one Database: the image's own a Service without a port taking tasks with `FOR UPDATE SKIP LOCKED`, each taken and done in one transaction and polled every second; `enqueue` a One-off job that adds a batch and exits 0 once workers have done it all; `cleanup` a Cron job deleting tasks done more than a day ago | jobs only, with no queue; a worker on the `notes` Database; `LISTEN`/`NOTIFY` instead of polling; a queue library (pg-boss, Graphile Worker) | step 4 and the worker Services of decision 98 each get a demo, and ProjectMatch's SQS consumers and DynamoDB TTLs take the same shapes after v1; `enqueue` waiting makes `oup job run` the proof that the workers ran, before there is a log stream; the Pooler's transaction mode has no `LISTEN`; plain SQL shows the pattern decision 8 points customers to. Costs: a task holds its transaction (and a Pooler connection) while it runs, and an empty queue costs a query per replica a second |
| 103 | The log stream is chunked HTTP of NDJSON, one LogEntry per line, read by the control plane from the Kubernetes logs API per container and merged; a followed stream lists the pods again every 5 s and lasts at most an hour | plain text lines with a pod prefix (Heroku `logs --tail`, `kubectl logs -f --prefix`); Server-Sent Events; WebSockets (Render, Railway); polling a JSON endpoint with a cursor (Fly.io) | structured entries need no parsing in the dashboard and can gain fields; `fetch()` reads a chunked body while sending the `Authorization` header, which `EventSource` cannot, so SSE would put the token in the URL; the pod list again picks up rollouts and restarts without a watch. Costs: each follower holds one Kubernetes API connection per container on a control-plane replica (hence 10 followed streams per Account and replica), an idle stream lists pods every 5 s, and a client that wants more than an hour reconnects |
| 104 | The customer egress policy (`service-egress`, `job-egress`) also allows Traefik's pods by namespace and pod selector, on their container ports 8000 and 8443 | Traefik on `hostNetwork`; a Bucket endpoint inside the cluster for Services; leaving it and documenting it | a pod connecting to its own node's public IP is DNATed by the hostPort to Traefik's pod IP (10.42.x) before k3s's policy filter sees it, so the private-range exclusion refused it: a Service calling a Bucket or any platform hostname failed whenever DNS gave it its own node, always with one Site down (found by `spa-api` on the dev cluster, 2026-11-09). Kubernetes leaves ipBlock behaviour around such rewrites undefined; allowing the ingress controller by selector is the usual answer (Calico, Cilium). The pods gain nothing over the public address: Traefik routes by Host. `hostNetwork` would move Traefik's admin and metrics ports onto the hosts |
| 105 | The customer egress policies (`service-egress`, `job-egress`) leave the nodes' addresses (InternalIP and ExternalIP, /32 and /128) out of the internet and allow them on TCP 80 and 443 only. The Services and Jobs operators list the Nodes on every pass and watch them to start a pass at once when a Node joins, goes or changes its addresses; with no Nodes, a Node without an address or a failed listing, the pass applies and deletes nothing. Their ClusterRoles gain `list` and `watch` on Nodes | a host firewall rule dropping pod traffic to the nodes but for 80 and 443; the node-to-node ports on Tailscale addresses; leaving it, as each port needs a certificate or token | pod traffic leaves with its node's address, so the host firewall, which admits everything between nodes, cannot tell a customer's pod from the platform's: a host rule would also cut off the platform pods that use the Kubernetes API (through the `kubernetes` Service, rewritten to a node's 6443) or kubelet, or need holes that reopen them. Tailscale as the node mesh reverses decision 28. k3s's policy controller has no notion of a node, so the operators supply the addresses, as Cilium's `world` entity leaves out `host` and `remote-node` and Calico users keep node addresses in a GlobalNetworkSet. Planning without the addresses is no fallback: pruning would delete the policy, and a new Project's pods would start without one; the cost is that while any Node has no address (a Node registering), no Service or Job is created, changed or deleted. Only the addresses a Node reports are left out, so a node's every public address must be given to k3s. The watch only wakes the pass, which lists the Nodes itself, so a broken watch costs at most one interval. Before, a Service's pod reached 6443, 10250 and 2379 on every node. Tested on the dev cluster (2026-11-09, with decision 104), the pass run under the Services operator's ServiceAccount: from a pod on each compute node 6443, 10250, 2379, 2380 and 3901 on all three nodes, `10.43.0.1:443` and the metadata endpoint were refused, while a Bucket answered through 443 of either compute node; the same policy without the node addresses left them open; with `list` on Nodes taken away the pass logged the 403 and left the policy as it was |
| 106 | The platform's monitoring is kube-prometheus-stack (Prometheus and Alertmanager once per compute Site, Grafana once), Loki single-binary once per Site, the third Site included (replication factor 3), with its data in a Garage bucket, and Alloy shipping the platform's namespaces' logs; Prometheus's pods may reach each Project's CloudNativePG pods on their metrics ports, nothing else of a Project (NetworkPolicy `database-metrics`) | VictoriaMetrics with VictoriaLogs; Prometheus alone without Grafana and Loki; one instance on the third Site; one instance anywhere; one Loki (its WAL disk is bound to its node, so it cannot move off a dark Site); two Lokis with replication factor 2 (both are needed for every write) or 1 (tested: Loki never forgets the last other member, so a dark Site stopped all writes); two independent Lokis written twice by Alloy (no load on the third Site, but two copies and two datasources); the metrics ports opened in `project-isolation` (every pod of a Project, from every pod in `monitoring`) | the standard stack: CloudNativePG, Traefik and cert-manager ship metrics and rules for it, and most documentation fits; one replica per compute Site keeps alerting through a Site failure; Loki's data in Garage survives a lost pod or Site with three copies, and three Lokis keep logs coming in and queryable while any one Site is dark. This puts a platform workload on the third Site, which decision 24 had kept to etcd and Garage. Costs: up to 1 GiB of RAM for Loki on the third Site, which must be sized for it next to etcd (about 8 GB), and about 1.5 to 2 GB of RAM per compute Site, once for the platform and not per customer, which each Site's spare capacity (decision 19) must hold, and two copies of the metrics |
| 107 | Alerts go by e-mail through SES's SMTP interface with the existing send-only key; the always-firing Watchdog is pinged to healthchecks.io every minute as a dead man's switch | push through ntfy or Telegram; e-mail without a dead man's switch | no new provider for the alerts themselves; without the switch a dark cluster or a dead Alertmanager sends nothing, and silence looks like health. healthchecks.io gets no customer data, only the pings. Costs: e-mail is slow to notice at night; healthchecks.io is one more account (docs/self-hosting.md, section 10) |
| 108 | (Since decision 189 a restore creates a Postgres server, `restoreFrom: {serverId, targetTime?}`, with every Database the server had; a Database restore is refused for a server that held others.) A restore is a field of creating a Database, `restoreFrom: {databaseId, targetTime?}`, for any Database of the same Project, live or deleted within the retention window; without a target time, the latest point the archive reaches. Memory, storage and Home site are given as for any Database (`oup pg restore` defaults them to a live source's). The API refuses a time before the source's oldest base backup (its ObjectStore's recovery window) or less than 5 minutes before now or the source's deletion. Once the restored Cluster has a ready instance, the restore is recorded as finished and the Cluster is rendered without the recovery bootstrap | a route on the source, `POST …/databases/{id}/restore` (cannot address a deleted source); letting CloudNativePG fail an unreachable time | DigitalOcean's `backup_restore` on create, Fly's `--fork-from`: one route, the same checks and Holds as any create, and decision 60's promise that a deleted Database can be restored is reachable through the API. A restore that could only fail would leave a Database stuck in `provisioning`. Costs: the API reads the ObjectStore (`get` on `objectstores` for the control plane); a deleted source is restored by its id, which only `oup pg delete` prints, since deleted Databases are not listed |
| 109 | Databases' volumes are thick logical volumes from TopoLVM in the volume group `openupstream` on each compute Site, placed through Kubernetes' storage capacity tracking (no scheduler extender), 10 GB of each group spare; on the dev cluster the group is a Hetzner Cloud Volume per compute VM | thin provisioning with an overprovision ratio; local-path on the dev cluster; a loop device on the VM's disk | one Database filling its volume never stops another, and nothing new needs watching; RAM, not disk, fills a node first (decision 1), so thin's density buys little while its full pool would stop every Database on the node. A cloud volume is a real block device, so the dev cluster sets up storage as the servers do. Costs: storage billed but unused still takes disk; about €0.005 an hour per dev session for two volumes. Replaces decision 52's local-path storage |
| 110 | `PATCH …/databases/{id}` takes `memoryMb` (up or down) and `storageGb` (up only); growing either is refused while the Account has a Hold, and with 507 when TopoLVM reports no room; the API reports `resizing` until the Cluster's spec has the row's sizes and no volume is growing. A rolling restart restarts the primary in place after the standby, with a 30 s smart shutdown and PgBouncer's `server_login_retry` at 1 s | storage only; resizing by recreating the Database; switchover (8 s pause, but the primary leaves its Home site); switchover and back; a temporary third instance in the Home site (a full copy per resize) | a volume cannot shrink, and TopoLVM grows one online; memory changes are CloudNativePG's rolling restart; in place keeps the primary where Services expect it, and the shorter shutdown wait cut a resize from 4 to 1.5 minutes with one 12 s write pause (dev cluster, 2026-11-15). The state comes from comparing sizes, so no spec version is needed. Costs: the control plane lists CSIStorageCapacity and PVCs; the room check is racy (two requests can take the same space); a shrunk Database's data must fit its memory's working set; a smaller disk means restoring into a new Database |
| 111 | (Since decision 199 a customer's server whose growth they stopped, by its maximum, auto-grow off or a Hold, is their customer alert `PostgresServerStorageAtMaximum`, not `DatabaseVolumeFull`.) Storage grows by itself, on by default and without a limit unless the customer sets `maxStorageGb` (`autoGrow: false` turns it off): once a Database's fullest volume is 90% used, a control-plane pass raises `storageGb` by half (at least 1 GB), never past the maximum and by less if the nodes have less room, through the same path as decision 110; not while the Account has a Hold. Usage comes from the platform's Prometheus (`kubelet_volume_stats_*`). The API also checks memory room before accepting a size | off unless set, with a maximum (RDS); +max(10%, 1 GB) at 10% free (RDS's step, scaled down); TopoLVM's pvc-autoresizer (grows PVCs behind CloudNativePG's and the row's back); the kubelet's stats API (needs `nodes/proxy`, which reaches every pod); Postgres sizes over SQL (misses WAL and temp files) | a full disk stops every write, and most customers never set a limit; Supabase grows by half at 90% too, fewer and larger steps than RDS. TopoLVM grows in seconds, so no cooldown is needed. Prometheus already scrapes every volume. The pass also grows the PVCs of a Cluster CloudNativePG stopped for a full disk (it waits for them without growing them), so the control plane may patch PVCs. Costs: storage is a ratchet and, without a limit, a runaway writer grows the bill until the node is full (`DatabaseVolumeFull` alerts); without Prometheus nothing grows; a held Account's Database fills up |
| 112 | (Since decision 150 the single node's Site is `SITE`, `hetzner-fsn1` unless set, and it is labelled the compute and default Site.) (Since decision 124 a single node has Prometheus too: usage is shown and metered there; storage still does not grow by itself.) A single-node dev cluster ([ADR-0004](docs/adr/0004-single-node-dev-cluster.md)): two layouts, `multi-node` (one node per Site) and `single-node` (one node standing in for every Site, development only), recorded once in the ConfigMap `openupstream-system/cluster-layout` by `install-multi-node.sh` or `install-single-node.sh`, which refuse a cluster without a node in each Site or with more than one node; every install step reads the layout. In single-node Garage and Loki keep one copy, a Database runs one instance and one PgBouncer (`layout` in the DatabaseConfig) on k3s's local-path storage instead of TopoLVM, so the API's room check finds no capacity and accepts sizes unchecked, the platform's per-Site components run once, and the node carries the label of `hetzner-fsn1`, so the API and placement stay unchanged. `infra/dev-cluster` installs onto any k3s cluster (`k3s-single-node.sh` sets one machine up over SSH); the Hetzner VM scripts move to `infra/dev-cluster-hetzner`. `dns.sh` reads the compute nodes' addresses from Kubernetes (ExternalIP first), so a home node's private or Tailscale address (`NODE_ADDRESS` in `k3s-single-node.sh`) goes into public DNS; the domains are required in single-node and may be names inside a bunny.net zone, certificates come from Let's Encrypt through DNS-01, by default from the production issuer, an exception to decision 70 | three VMs on one machine (manifests unchanged); TopoLVM on a single node from the free space of the OS's volume group (needs a room check per existing Site, and Database volumes next to the root volume); k3d (three k3s nodes as containers); detecting the layout from the node count; a local CA with sslip.io or a home DNS name; the API refusing `ovh-lim` in single-node | the three-node rules only protect against a machine failing when the nodes are different machines: three VMs on one box need about 24 GB of RAM and two or three copies of every byte for redundancy that is not there, while one node with one copy needs about a third of that. k3d shares that cost and may not run gVisor inside a container. A recorded layout cannot flip when a three-node cluster has temporarily lost two nodes, and a step run again on its own (e.g. `platform.sh` for `CLI_CLIENT_ID`) installs the same way. Public DNS pointing at a private address and DNS-01 give real certificates with no inbound connection and no CA to trust. Costs: no failover and no test of placement or the third Site on such a cluster, Database sizes neither reserved nor checked, storage growth (decision 110) never completing and automatic growth (decision 111) off there, downtime when its only Database instance restarts, no certificates for custom domains (HTTP-01 cannot reach it), and routers with DNS rebinding protection need an exception for the domain. Tested on a Minisforum mini PC on Ubuntu 26.04 reached over Tailscale (2026-11-15, k3s 1.36): 21 pods running, one instance per platform Database, DNS pointing at the Tailscale address, the API and madAuth answering with Let's Encrypt certificates (after decision 113) |
| 113 | On nodes with AppArmor, containers run under our copy of containerd's profile `cri-containerd.apparmor.d` (`infra/apparmor`), containerd 2.3's own plus signal and ptrace rules for the stacked label `cri-containerd.apparmor.d//&unconfined`; installed into `/etc/apparmor.d` and loaded before k3s by `k3s-single-node.sh`, on every run. Delete it once k3s ships containerd's fix (containerd #14487) | `kernel.apparmor_restrict_unprivileged_unconfined=0`; the Databases' pods `Unconfined`; staying on Ubuntu 24.04 | Ubuntu 26.04 stacks every container's profile on `unconfined`, and containerd's rules name only the unstacked label, so a container's processes cannot signal each other: on the Minisforum (2026-11-15) every Postgres failed with `could not signal for checkpoint: Permission denied` and stayed in recovery. The copy fixes exactly that rule, as upstream does, and keeps the containers confined; the sysctl would switch off Ubuntu's restriction on unprivileged user namespaces for every program on the machine, and `Unconfined` drops AppArmor from the Databases. Costs: our copy lags behind changes to containerd's profile until it is deleted, and it must be in place before k3s first starts. The Hetzner dev cluster runs Ubuntu 24.04 and does not need it yet; production nodes on 26.04 will |
| 114 | Metering: a control-plane pass turns every completed hour into one usage event per Resource and unit. CPU seconds of all Resources come from the CPU agent through Prometheus (decision 115; since decision 195 CPU-hours of Services and Jobs from their pods' requests, and none for Databases), memory of Services from running pods' requests (since decision 193 their limits) and of Jobs from each run's request × run time (kube-state-metrics); egress from Traefik's per-rule response bytes, with an IngressRoute per Domain and Resource so each rule's metric names its Resource; Databases' memory and storage from their rows; Buckets' storage from Garage. Jobs are Resources of their own. Metered hours are listed; the billing service reads monthly sums per Project, Resource and unit | the Kubernetes metrics API (a sampled rate, not a counter); daily events; raw events to the billing service; one IngressRoute per Domain and the rules' hashes recomputed by metering (reproduces Traefik's internal naming; a Route deleted before its hour is metered is lost) | the counters are already scraped and exact over an hour; hourly events bill a Resource for the part of an hour it lived. Costs: billing depends on Prometheus (an outage longer than 14 days loses revenue, never overcharges); a Bucket's bytes are those at metering time, not the hour's average; a Project purged before its last hours are metered is not billed for them |
| 115 | (Since decision 195 CPU is billed as configured; the agent's counts serve the usage and capacity figures.) CPU seconds come from our own CPU agent, a DaemonSet on the compute nodes that reads each pod's total from its cgroup every second and when its last process exits (`cgroup.events`), and serves it to Prometheus, kept 15 minutes after the pod ended; metering bills a pod's total at the hour's end less at the previous hour's end | cAdvisor's counter (misses up to 30 s at each end of a pod's life and all of a run shorter than a scrape); Jobs' CPU as reservation × run time (Fargate, Cloud Run, Fly.io bill containers that way); measured CPU with short runs free | the kernel counts every pod's CPU exactly, but the count goes with the cgroup half a second after the pod ends; reading it then makes measured CPU exact for every Resource, short Job runs included, with one meaning for all. Costs: a component of our own on every compute node (read-only cgroup mount, listing its node's pods), and it races the cgroup's removal: if it loses, at most about a second of CPU is missing |
| 116 | The dashboard is static files that call the API from the browser, authenticated by madAuth's session cookie, which the API takes as a session token only; the SDK takes `session: 'cookie'` in place of a token. How the cookie reaches the API, and how a request forged by another site is told apart, is decision 120 (first decided as a cookie for the whole platform domain, sent to `api.<platform domain>` with CORS and an `Origin` check) | the dashboard's server reading the cookie and calling the API with it as Bearer (a backend-for-frontend); an OIDC access token held by the page's JavaScript, like `oup`'s | madAuth's session cookie is HttpOnly, so a page cannot send it as Bearer. No Node server to run for the dashboard: it can be served like any static site, and log streams (#103) go straight to the API. No token a script could read (XSS), and a session carries the e-mail address that creating an Account needs, which an access token does not. Cost: a script injected into the dashboard itself, or a browser extension, can still call the API as the Member |
| 117 | (The node setup is built, decision 271.) Production servers are ordered by hand in the providers' consoles and set up by shell scripts over SSH: the platform install is the dev cluster's (`infra/dev-cluster/install-multi-node.sh`), and the node setup (host firewall, AppArmor profile, gVisor, volume group, k3s) is to be one script used for production and by `infra/dev-cluster-hetzner/up.sh`, not written yet; no Terraform, `infra/terraform` is removed. This replaces the Terraform setups that ADR-0002's consequences and `infra/README.md` named | Terraform for the OVHcloud server order and the bunny.net records, scripts for the nodes | Hetzner's dedicated servers and netcup have no official provider, so Terraform would manage one server order and DNS records that `dns.sh` already writes from the nodes' addresses, at the price of a state file with secrets kept outside the cluster and a second DNS path the dev cluster does not test. One path means every dev session tests the production install. The backup bucket is made by hand (`docs/self-hosting.md`, section 4), the DNS records and health checks by `dns.sh`. Costs: nothing reports a firewall rule or record changed by hand, so the scripts must be safe to run again |
| 118 | (Since decision 193 each disk also has a swap partition outside the RAID.) The two NVMe disks of each compute server are mirrored by software RAID 1 in two parts: a small one for the operating system and the rest, left empty by the installer, as the volume group `openupstream` (`infra/topolvm/vgcreate.sh /dev/md…`) | both disks in the volume group without RAID | a dead disk costs a disk swap; without RAID it takes down every Database instance on it, their primaries fail over and each instance is rebuilt from the other Site while its Database runs on one copy. Two parts keep the system's disk use and the Databases' apart, and a default install would give the whole mirror to `/`. Costs: half the room for Databases, and changing it later means reinstalling the node |
| 119 | (Replaced by decision 272: no OVHcloud server is ordered.) The production servers are ordered one after another: OVHcloud first on a monthly term, to measure FSN1↔Limburg RTT with WireGuard over a few days, then Hetzner and netcup. The OVHcloud server is a RISE-2 or RISE-S with 64 GB and two NVMe disks; the order waits until one is in stock in Limburg | all three at once; what Limburg had in stock on 2026-11-15: RISE-1 (32 GB only), Rise-Game-1 with 64 GB (game range, its DDoS filter in front of WireGuard's UDP), RISE-2 with 128 GB (about €53/month more), ADVANCE-2 (about €100/month more); another provider for this Site, checked the same day: IONOS (64 GB for €69/month only with a 4-core CPU from 2017 and hardware RAID, 8 cores only on a 12-month term or for €171), webtropia in Düsseldorf (from €160), Cherry Servers in Frankfurt (from $186), Contabo (out of stock) | if Limburg's latency does not hold, only one month of one server is lost and ADR-0002 can still change; both compute Sites get the same RAM, since each must carry the other's Services (decision 33's cost stays). Another provider would also need its latency measured, a new ADR and the Site's name `ovh-lim` changed. Costs: production waits for OVHcloud's stock, for which it gives no date |
| 120 | (For the hosted service that host is `console.openupstream.com` since decision 123.) The API is under `/api` of the platform's host, `https://openupstream.com/api/v1/…`, for the dashboard, `oup` and the SDK alike; `api.openupstream.com` is gone, which supersedes that part of decision 67. Traefik routes `/api/*` to the control plane and strips the prefix, so its routes still start at `/v1`. madAuth's session cookie stays host-only (no `COOKIE_DOMAIN`), and the API reads it only on requests with `Sec-Fetch-Site: same-origin`; the API sets no CORS headers | the cookie for the whole platform domain with CORS and an `Origin` check (decision 116 as first built); the API at both `api.` and `/api`; madAuth also served on `api.` with a hand-over of the session by a one-time code after every sign-in and renewal; a short-lived access token from madAuth for the page; the control plane mounted under `/api` itself | browsers know only a host-only cookie or one for a domain and all its subdomains: the latter sent production's session token to every host under `openupstream.com`, dev clusters at `dev.openupstream.com` included, which could replay it. Host-only, no subdomain ever sees it; same origin needs no CORS and no preflights; one address for every client, one DNS record and one certificate name fewer per installation. A page cannot set `Sec-Fetch-Site`, and every current browser sends it (Safari since 16.4), to HTTPS and localhost origins only; without it the answer is 401, so the dashboard needs HTTPS, as madAuth does in production. Stripping at the ingress leaves the control plane the same locally, in tests and on its internal port. Costs: the paths `/api`, `/auth` and `/.well-known` are taken on the dashboard's host, and the API shares that host's ingress, apart only by path and its own rate limit; `Location` headers name `/v1/…` without the prefix; SDK 0.2 and `oup` 0.1 default to the old host and need `baseUrl` or `OUP_API_URL` |
| 121 | (Since decision 199: what a gVisor pod writes to `/tmp` is a tmpfs inside the sandbox and counts against its memory, not this limit; its root filesystem counts here, measured 2026-11-30.) Every pod of a Service or Job may write 2 GiB to its container's filesystem and logs: an `ephemeral-storage` limit of 2 GiB with a request of 100 MiB, the same for all, not billed and not a field of the API | the limit also as the request (reserved: the scheduler never promises more disk than a node has); a `diskMb` field per Service and Job; no limit, relying on the kubelet's eviction under disk pressure | without a limit one customer's container could fill a node's system disk, and the kubelet then evicts other customers' pods. DigitalOcean App Platform fixes 4 GiB, Azure Container Apps 1 to 8 GiB by vCPU, Cloud Run counts files against memory. gVisor keeps a container's writes in a file in the container's root on the host, which the kubelet counts: a gVisor pod that wrote 2.4 GB was evicted within seconds (dev cluster, 2026-11-15). A request must be given, since Kubernetes takes the limit as the request otherwise, and reserving 2 GiB per pod would cap a node at its system disk's size / 2 GiB, a disk decision 118 keeps small. Costs: not reserved, so many pods filling up at once can still put a node under disk pressure, where the kubelet evicts the pods furthest above their request first; a customer who needs more scratch space has no setting for it; an evicted pod whose process exits 0 on the kill is reported as succeeded (seen on that test's pod), so such a Job run looks successful |
| 122 | Every pod of a Service or Job is limited to 300 Mbit/s each way by the annotations `kubernetes.io/{ingress,egress}-bandwidth`, which the `bandwidth` plugin of k3s's CNI enforces, and a bandwidth agent, a DaemonSet on the compute nodes from the operators' image, sets each bucket's burst to 0.1 s of its limit and, while the node's uplink is above 80% of its speed, lowers all customer pods' limits to the fair share (max-min: pods below it keep their traffic, the others split the rest, at least 10 Mbit/s) | 100 Mbit/s fixed without an agent; egress only; a limit that grows with the CPU; the fixed limit alone; a fair queue (cake, fq_codel) on the uplink instead of an agent; Cilium's bandwidth manager | one pod could fill a node's uplink for everyone on it. The annotation is all that k3s needs and holds from a pod's first packet, also under gVisor, but the CNI reads it once, when the pod starts, and containerd asks for the largest burst there is: a pod at 300 Mbit/s received 2.1 Gbit/s for two seconds and sent above its limit for as long as measured (dev cluster, 2026-11-15); with the burst set by hand it held 296 Mbit/s both ways from the first second. 300 is generous for a web app, and four pods at it fill 1 Gbit/s, so the limit must come down under load: a fair queue shares by connection, not by customer, and Cilium would replace flannel and k3s's policy controller for a limit that is fixed per pod as well. None of Azure Container Apps, Fargate, Cloud Run, DigitalOcean App Platform or Fly.io documents a limit per container. Costs: a component of our own on every compute node that runs as root with NET_ADMIN on the node's network, which can change the node's whole network configuration (decision 90 installed gVisor by script to leave nothing privileged running; this is the one exception, with no API access, no port and a read-only filesystem); a pod started while the agent is down has the 512 MB burst until it is back, and a lowered limit stays until then; the uplink's speed is one setting for all nodes where the interfaces do not report it (`UPLINK_MBIT` of `platform.sh`), and without one nothing is lowered; a pod's bucket counts all its traffic, so what stays on the node (to a Pooler, from Traefik) is limited with the rest while the uplink is full, whoever fills it; limiting what a pod receives does not stop the packets from arriving at the node |
| 123 | (Since decision 132 the website has `openupstream.com` and the waitlist is its page `/waitlist`; since decision 215 the waitlist has no host of its own and `WAITLIST_DOMAIN` is gone.) The dashboard is served on every cluster by an nginx image of its own (`ghcr.io/openupstream/dashboard`: the static export, built per commit by the Images workflow, installed by `platform.sh`) at every path of the platform domain that madAuth and the API do not have. The platform domain of the hosted service is `console.openupstream.com`, which is also the default API address of the SDK and `oup` (`https://console.openupstream.com/api`, SDK 0.3.1 and CLI 0.2.1). `openupstream.com` is the product's welcome page and never the dashboard: the waitlist moves there as a host of its own (`WAITLIST_DOMAIN`, with its own DNS record and certificate), required and different from the platform domain whenever `SIGNUP=closed`. Supersedes the hosted host of decisions 67 and 120 and the waitlist's place in decision 86; settles the former Open question 22 | a Bucket of the platform Project behind a Domain, deployed with `oup site deploy`; the control plane serving the files on a further port; the dashboard under `/app` next to the waitlist at `/`; the waitlist moved to `/waitlist` with the dashboard at `/` | the sign-in page must not depend on the product it is the door to: a Bucket needs Garage, the Routes operator and a signed-in deploy before anyone can sign in, and the control plane serving it would restart the API for every dashboard change and take the page down with it. nginx with read-only files needs nothing and is versioned with the commit like the other platform images; the same files can move to a Bucket later. A welcome page and a console are different things with different visitors, so they get different hosts instead of sharing paths: no priorities between routes, no `/app` in every address, and an installation that is not ours simply has no welcome page. Cost: one more image and two more pods; SDK 0.3.0 and CLI 0.2.0, published hours earlier, default to an address that never served the API |
| 124 | The API says what a Project's Resources use now: `GET /v1/projects/{id}/usage` lists each Resource with its instances (pods under our own word: Site, state, restarts, start) and their current CPU, memory and, for Databases, disk, next to what was given; the SDK has `getUsage` (0.4.0). The figures come from the platform's Prometheus, which is therefore part of every install, a single node included: `monitoring.sh` runs before `platform.sh` in both install scripts and, without `ALERT_EMAIL`, sends no alerts and needs no SES key or healthchecks.io URL. `DATABASE_VOLUMES=shared` (set on a single node) tells the control plane that Database volumes are directories of the node's disk: storage auto-grow stays off there and a Database's disk use is read from Postgres (databases plus WAL) instead of the volume. Changes decision 112, where a single node had no Prometheus and recorded no usage | the Kubernetes metrics API (metrics-server, in every k3s) for CPU and memory, with disk only where Prometheus exists; our own node agent reading memory and volumes too; metered usage per month as what the dashboard shows; totals per Resource without instances | one source for what is shown, billed and grown on, so the dashboard and the invoice cannot disagree about CPU, and history for graphs is already kept (15 days). metrics-server has no disk and no history and would be a second source; an agent of our own is the most code and needs the kubelet's mounts. A customer asks "which replica is busy or restarting", which totals do not answer. Volume usage on local-path is the whole disk's (25 GB for an empty Database on the single-node dev cluster), hence Postgres's own figures there, which leave out temporary files. Costs: Prometheus, about 1 to 1.5 GB of RAM, on every cluster, self-hosted ones too; without it the answer lists instances and measures nothing; CPU is a two-minute average with scrapes every 30 s, so a new pod shows no CPU for its first minute; the control plane asks Prometheus on every request (three queries per Project; four since decision 206, five since decision 207) |
| 125 | `oup` is documented on the dashboard's `/cli` page, readable without signing in. Its text is the part of `cli/README.md` between two marker comments, read when the dashboard is built and shown by a small parser of our own (paragraphs, list items, code); a test fails when that part uses anything else. The browser puts the installation's own API address into the sign-in command when it is not `oup`'s default | a documentation site of its own (Docusaurus, VitePress and the like, as Fly.io, Render and Railway have); linking to the README on GitHub or npm; a page written by hand in the dashboard; a Markdown library (`react-markdown`, `marked`) | the page comes with every installation and knows its address, which a public site and the README cannot: `oup login` without `--api` signs in to the hosted service. One text, so the README, npm's page and the dashboard cannot disagree. The README uses three kinds of Markdown, which is 60 lines to parse and no dependency in the browser bundle. Costs: the README's wording now also serves customers, and its pointers to decisions are cut from the page; it names the hosted service's Sites and a standby in the other one, also on an installation with one node; anything beyond the three kinds needs the parser extended; a single long page, with no search and no versions per `oup` release |
| 126 | (Since decision 140 the level a Member may pick depends on their role or grant, and since decision 143 a removed Member's roles are dropped.) Run on the Hetzner dev cluster 2026-11-17 ([ADR-0005](docs/adr/0005-database-access-from-outside.md); SDK 0.5.0, `oup` 0.4.0): a Member reaches a Database from their own machine with `oup pg proxy`, which listens on a local port and carries connections over a WebSocket through Traefik on port 443, at `pg-<project id>.<customer domain>`, to a forwarder pod in the Project's namespace, one per Project (an entry point of the operators' image, applied by the Databases operator and never deleted by it), which copies bytes to the Database: its Pooler at `read` and `write`, its primary at `owner`, so that migration tools' advisory locks work. Traefik asks the control plane (`GET /v1/database-tunnel`, through ForwardAuth with the caller's Authorization header alone) whether the caller's token may reach the Project before it forwards, behind a per-IP rate limit (10 tunnels a second, bursts of 50). Each Member, and each API key, gets Postgres roles of their own per Database, whose passwords the control plane keeps encrypted and returns to `oup`, one per access level they use (`--access read`, the default, `write` or `owner`, which acts as `app`: a member of `app` whose default role `oup` sets to `app` as the role itself, so what a migration creates belongs to `app` and no superuser is needed; at most 5 connections per `owner` role); the Databases operator adds them to the Cluster's `managed.roles`, CloudNativePG reads each password from a Secret the control plane writes; every Member picks their own level until there are Member roles (Open question 9). The `app` password is still never returned (decision 61) | a public endpoint per Database (Traefik TCP with TLS SNI); Tailscale; a WireGuard gateway per Project (wireproxy) | no new port on the nodes and no Postgres login facing the internet; nothing to install besides `oup`, which as a Node package would have to ship a WireGuard binary; the forwarder is a pod of the Project, so `project-isolation` covers it unchanged. Hosted tools that cannot run `oup` still need the public endpoint (Open question 13) |
| 127 | The dashboard deploys Services from public images only: its form has no fields for a private registry's user and password, which stay with `oup service deploy --registry-password-stdin` and the API. A Service that has credentials shows that it does, and the dashboard changes and redeploys it like any other | a user and a password field in the form (Render, Railway and Fly.io's dashboards take registry credentials this way); a registry credential stored once per Project and picked in the form | the dashboard's promise is that its JavaScript never holds a credential (#116): a registry password typed into the page would be the first secret a script injected there could read, for a case `oup` already covers without the value ever being an argument or on screen. Credentials per Project are the better answer and a change of the API, so they are a decision of their own when asked for. Cost: a customer with a private image needs `oup` for the first deploy and for every change of the credentials |
| 128 | The dashboard does not show a Bucket's key. Its Project page reads Buckets from the list call alone, which leaves the key out, so the secret never reaches the browser; the card shows the S3 endpoint and where Routes serve the Bucket. An S3 client's key comes from the API (`GET /v1/projects/{id}/buckets/{id}`), and `oup site deploy` fetches it itself | a "Show access" button that fetches endpoint, key id and secret for one Bucket (Cloudflare R2 and Hetzner Object Storage show an S3 secret once, when it is created) | the same promise as decision 127: the dashboard's JavaScript holds no credential (#116), and a Bucket's key may write. Cost: a Member who wants the key for an S3 client has to call the API, since `oup` has no command for it yet |
| 129 | The dashboard lists a Project's Secrets by name and deletes them; it has no field for a value, which is set and replaced with `oup secret set` (from stdin) or the API. Its Job form, like the Service form (#127), takes public images only, and deploys a Job with the image's own command: another command, a run's arguments and variables stay with `oup job deploy` and `oup job run` | a name and a write-only value field (Render, Railway, Fly.io and Vercel take secret values in their dashboards and never show them again); the same with registry credentials in the Service and Job forms, revising decisions 127 and 128 | one rule for all three decisions: the dashboard's JavaScript holds no credential (#116), typed or fetched. A command typed into one field would need quoting rules of its own, and a run's variables are often secrets. Cost: a Member without `oup` cannot create or rotate a Secret, the most common thing other dashboards offer here; if that hurts, the rule to revisit is "the page may send a secret, never receive one", for all three at once |
| 130 | (Since decision 132 the Bucket belongs to a Project of an Account of ours, not to the platform Project, and the site is deployed by a workflow.) The public website is a workspace of its own, `website/`, for `openupstream.com`: a page per product (`/postgres`, `/object-storage`, `/static-sites`, `/containers`: what it is and what to know before choosing it) and the technical documentation under `/docs` (how to use it), built with Astro Starlight from Markdown files in the repository. A build fails on frontmatter that does not fit the schema (a key it does not know is ignored) and on a broken internal link, and writes `llms.txt`; search is Pagefind's index, built with the site. The `oup` reference is the marked part of `cli/README.md`, written into the docs when the site is built, so decision 125's one text now has three readers. The site is to be served from a Bucket of the platform Project behind a Route and deployed with `oup site deploy`; it is built and checked in CI but not deployed yet (Open question 24). Extends decision 125, which turned a documentation site down for the `oup` page alone: the dashboard's `/cli` page stays | the docs at `docs.openupstream.com` or under the dashboard's host; one `/features` page, or only an overview page per product inside the docs; Docusaurus, Next.js with MDX, VitePress, the dashboard's own parser extended; served by an nginx image of its own like the dashboard (decision 123), or as more pages of the control plane's waitlist app | visitors of the documentation arrive on the domain that has the welcome page and the sign-up, which a subdomain or the console's host would not give; a page per product can be found for that product (Supabase has `/database` and `/storage` next to `/docs`) and says what the product is in the words of one deciding, while the docs speak to one already using it. Starlight keeps `.md` files plain Markdown (Docusaurus reads them as MDX unless told otherwise), checks frontmatter against a schema, ships its search without a service of another company (Docusaurus's is Algolia, or a community plugin) and sends pages as HTML with next to no script; all four are MIT licensed throughout. A Bucket behind a Route is the product serving its own site. Decision 123 turned a Bucket down for the dashboard because the sign-in page must not depend on the product; the website is not the way in, so that reason does not hold here. Costs: while Garage or the Routes operator is down, so is the documentation, when customers may look for it; a second web framework next to Next.js; link checking and `llms.txt` are community plugins, and docs per `oup` release would be another; the pages restate `docs/scope.md` and this file for customers, so a change to a product has to be made there too |
| 131 | The dashboard shows a Service's and a run's output as a live tail: opening "Logs" reads the last lines per container and then follows the log stream (#103) from the browser, with the session cookie, until it is closed, the stream ends (every pod gone, an hour passed: a Service's log then follows again by itself every 5 s, so it can be opened while the Service is being deployed; a run's log offers "Follow again") or the tab is hidden, which ends the stream; when the tab is looked at again it follows again from then on, keeping the lines it had and saying that what was written meanwhile is not shown. The page keeps the newest 2000 lines. The SDK reads the stream with a reader, since Safari cannot iterate a response body | the last lines with a Refresh button; last lines with a "Follow" switch (Render, Railway and Fly.io tail live in their dashboards) | watching a deploy or a crash loop is what the view is for, and lines of a pod replaced between two refreshes would never be seen. Cost: every open log holds one of the Account's 10 followed streams (#103), so many open logs, or tabs, make `oup logs -f` answer 429; a hidden tab gives its streams back for that reason |
| 132 | (Superseded by decision 215: the website owns `/waitlist`, `/privacy` and `/imprint`, the form posts to the control plane on the platform domain, and `WEBSITE_PROJECT_ID` is gone.) The website and the waitlist share `openupstream.com`: the website's Routes have every path, and the waitlist keeps `/waitlist…`, `/privacy` and `/imprint`, which stay the control plane's pages; the website's home page links to `/waitlist`, where the form now is (also still at `/` where no website is served). `infra/ingress/waitlist-route.yaml` gives those paths priorities above any Route's, and its catch-all rules stay below them. The website's Bucket, Domain and Route belong to an ordinary Project of an Account of ours, made through the public API; `WEBSITE_PROJECT_ID` names it to the control plane, and that Project alone may claim the waitlist's host, with the TXT proof of any claim. The workflow `website.yml` builds the site and runs this commit's `oup site deploy` on every merge to main that changes it, with an API key of that Account kept in the GitHub Environment `website`. Settles Open question 24 and changes decision 130's platform Project | the form on the website's home page, posting to the control plane; the waitlist on a host of its own (`waitlist.openupstream.com`); the waitlist at `/` and the website below prefixes; the Bucket in the platform Project with a Member of ours; deploying by hand | the consent text is stored with each address and versioned in the control plane, so a second copy on a static page could differ from what was agreed to; a second host costs a record, a certificate and a redirect for the links in e-mails already sent; the built site names its assets from `/` and a Bucket's Route strips its prefix, so it cannot live below prefixes only. The platform Project has no Members, and a key that may write there may delete the control plane's and madAuth's Databases, which a key in CI must not be able to; a Project of its own is what a customer has, and its key reaches the website only. A workflow keeps the site at what main says. Costs: one more click to the form; that Account passes the payment gate like any other, or has its Hold lifted by us, and its usage is metered; two certificates for one host (the waitlist's and the custom domain's); when sign-up opens the waitlist's route goes, and with it `/privacy` and `/imprint`, which the website links to and must then have itself; a path the site does not have gets Garage's own 404 |
| 133 | `oup bucket list`, `create`, `show`, `show-access-key`, `export-env` and `delete` act on the linked Project's Buckets. `show` prints name, S3 endpoint, region and access key id, never the secret. `show-access-key <name>` prints the key's id and its secret. `export-env <name> [--file <path>]` writes `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, `AWS_DEFAULT_REGION`, `AWS_ENDPOINT_URL_S3` (the endpoint above the Bucket's hostname, since clients put the name in front) and `BUCKET_NAME` into an env file, default `.env`: lines that set them are replaced, the rest of the file stays, a new file is created with mode 600, and the secret is not shown | `show --env` printing `export` lines (the flag does not say that a secret comes out); `show` always printing the secret; JSON only, as `oup job show` (`heroku config` and `aws configure export-credentials` print secrets plainly, `gh auth token` only in a command named for it) | a secret is printed only by the command named for it, and the common case, configuring a client, puts it into a file without printing it at all. This is where a Bucket's key comes from now that the dashboard does not show it (#128). Cost: `export-env` leaves an existing file's permissions as they are; the AWS CLI also needs `s3.addressing_style = virtual` in its config, which has no environment variable; that recent AWS SDKs read the variables by themselves is their documented behaviour, not tested here |
| 134 | S3 requests from Traefik pass through nginx in the Garage pods (a second container, port 3905, `nginxinc/nginx-unprivileged` by digest), which sets `Content-Length: 0` on a request without Content-Length and Transfer-Encoding and passes everything else as it came: URI, Host, headers, bodies unbuffered. Traefik's S3 route points at that port; the control plane and Loki keep port 3900 | Traefik's experimental fastProxy engine, which keeps the header (tried on the home cluster: it works, but would carry all HTTP traffic on an engine Traefik calls experimental, without tracing, and the header surviving is not a promise); a raw TCP route for `*.s3` (loses the retry of reads on another node when a Site is dark, and the access log); documenting `aws s3api delete-object` and waiting for Garage to accept the missing header | Traefik is built on Go's HTTP client, which sends no `Content-Length: 0` for a DELETE without a body and has no setting for it, while the AWS CLI's `s3 rm` and `s3 sync --delete` sign the header and Garage refuses a signed header that is absent (found 2026-11-17: the same delete worked directly against Garage). The fix touches S3 traffic only, sits where the pods already are on all three Sites, and can go once Garage accepts such requests. Cost: one more container per Garage pod to keep updated (50m CPU, 32 MiB requested), a local hop for every S3 request, a 502 instead of Traefik's retry on another node in the seconds between Garage stopping in a pod and the pod leaving the Service, and a change of its ConfigMap needs the pods restarted (it is mounted by `subPath`). Tested with the AWS CLI 2.39: `rm`, `sync --delete`, keys with spaces and `+`, a 20 MB multipart round trip, a presigned GET, an empty object; and `oup site deploy` |
| 135 | `oup domain list`, `add <hostname>`, `verify <hostname>`, `delete <hostname>` and `oup route list`, `add <address> --bucket <name> [--spa]`, `add <address> --service <name>`, `delete <address>` act on the linked Project's Domains and Routes. A Route is named by its address: the hostname with the path (`www.example.com/docs`, the hostname alone for `/`), or the path alone (`/docs`) on the Project's default Domain. `domain add` prints the TXT record and the CNAME to publish | one command `oup routes` with Domains below it (`oup routes domain add`), as the build order named it; naming a Route with `--domain` and `--path` flags (`fly certs add` and `heroku domains:add` use a noun per thing) | one noun per glossary term, as `pg`, `service`, `job`, `secret` and `bucket`; an address is what a person would type into a browser, and the default Domain's generated hostname never has to be typed. Cost: an address has to be parsed, so a path alone always means the default Domain, also in a Project that has a custom domain; the CNAME target is derived from the default Domain's hostname, as on the dashboard, since the API does not say it |
| 136 | `oup usage [--instances] [--json]` prints what the linked Project's Resources use now (decision 124) as a table: kind, name, CPU, memory and storage, each as used of what was given; `--instances` adds every running copy below its Resource with its Site, state and restarts; `--json` prints the API's answer. It says when it was measured, or that nothing is, and that this is not what is billed | instances always shown; a command per Resource kind (`oup pg usage`); JSON only, as the `show` commands (`kubectl top` and `fly status` print tables, with pods or machines on request) | one look at a whole Project is what the dashboard's page gives and what the question "what is using my memory" needs; instances make the table long, so they are asked for. With this the CLI has every command the build order planned. Cost: the number formats exist twice, in the dashboard and in the CLI, since neither can import the other and they are not the SDK's business |
| 137 | (Since decision 150 the three Site names are defaults of `SITES`, and the compute VMs carry the compute-site label.) A long-lived dev cluster at home: three Incus VMs on one machine (`infra/dev-cluster-incus`), carrying the three Site names, installed in the `multi-node` layout; NICs on a bridge in the home network, so the nodes' InternalIPs are private addresses that `dns.sh` publishes without a health check (it never health-checks a private or 100.64.0.0/10 address); the compute VMs' block volumes as TopoLVM's volume group; every command through `incus exec`, no SSH; `snapshot.sh` hibernates every Database (`cnpg.io/hibernation`), stops all three VMs at once, snapshots them and the volumes together, and wakes the Databases after the start, so no Database fails over. Sized for a 32 GB mini PC that shows Linux 28 GB (10 + 10 + 4 GiB). The host is Ubuntu Server with a bridge that keeps its port's MAC address (so the router's reservation holds) and a btrfs pool on a logical volume of its own; laptops reach Incus as a remote trusted by their client certificate, without a token. Run 2026-11-27 on a Minisforum UM790 Pro (Ubuntu Server 26.04 host, Ubuntu 24.04 VMs): all three nodes Ready, gVisor on the compute nodes, flannel over WireGuard; the Incus image lacks AppArmor's tools, which `up.sh` installs. The platform installed the same day with `install-multi-node.sh` at `incus.dev.openupstream.com` and `incus.dev.openupstream.app` (Let's Encrypt certificates through DNS-01; each platform Database's primary on `hetzner-fsn1`, its standby on `ovh-lim`). The router's DNS rebinding protection gets an exception for both domains rather than a DNS server of our own. Not reachable from the internet for now (open question 26) | home machines in two places and a Hetzner VM as the only ingress, joined over Tailscale (ingress would be a single point of failure, home upload speed would cap every response, etcd over home lines, and customer data in a private home: fine only for testing); Proxmox VE (a web UI, but a repo script would drive `qm` over SSH); libvirt (verbose: networks, disks and cloud-init seed images by hand); a local DNS server answering the dev domains (one more component to keep in step with `dns.sh`) | the Hetzner dev cluster costs little per session but is deleted after it, so it never runs apps for weeks, never tests an upgrade of a running cluster and holds no ProjectMatch installation; existing hardware runs this one 24/7 for its electricity. Incus is driven like `hcloud`, from the host or from a laptop through a remote, so agents can create, snapshot and reset it. Costs: one machine is every Site, so a host failure is not a Site failure, and the VMs are 0.1 ms apart instead of 6 ms; a dark Site's private address stays in DNS, so Chrome and Firefox may wait for it; custom domains get no certificate (HTTP-01) while it is not reachable. Does not touch the non-goal "own hardware", which is about production |
| 138 | Built 2026-11-17, run on the Hetzner dev cluster 2026-11-18 and 2026-11-27 ([ADR-0006](docs/adr/0006-invitations-roles-account-tokens.md), settles Open question 9): a Member has the role `owner` (everything, and the Account itself: Members, their roles and grants, invitations, Account tokens, payment method and invoices, the name), `developer` (every Project and everything in it, no Members) or none (only what grants give, decision 139). The creator of an Account is its first owner; existing Members become owners. An Account always keeps an owner: the last one cannot leave, be removed or lose the role, enforced by the schema. No billing role and no read-only role | three Account-wide roles with a viewer; Account roles plus a role per Project (Vercel Enterprise, Supabase Team); owner and member only (Fly.io); a billing role (Vercel, Render, GitHub); the role names admin and editor (Neon) | people who build and someone who manages who is in, without a grants matrix for every Member; narrow access is a grant, not a role. Billing belongs to the owners as at Neon, Supabase, Railway and Fly.io; the internal API gives the billing service each Member's role, so a billing role can come with its screens. "member" would collide with Member, "admin" with madAuth's `admin`. Cost: no developer can be kept out of production; an accountant is an owner or gets invoices by e-mail |
| 139 | Built 2026-11-27, run on the Hetzner dev cluster the same day ([ADR-0006](docs/adr/0006-invitations-roles-account-tokens.md)): a grant gives one Member, or one Account token (decision 144), access to one Resource at a level; Databases first, at `read`, `write` or `owner`. A grant is for using the Resource, not managing it: its holder sees the Database and its Project's name and opens `oup pg proxy` at the level or lower, but cannot resize or delete it, and sees no Secrets, logs, usage or other Resources of the Project. A grant goes with its Resource | grants on whole Projects; a read-only role for the whole Account | an analyst or a tool reads one Database and nothing else, which Neon's Collaborators and Supabase's project roles come closest to. Cost: a grants table, a check by grant in every route that a grant-only caller can reach, and screens for grants in `oup` and the dashboard; Buckets, Services and Jobs become grantable only with levels of their own |
| 140 | Built 2026-11-27, run on the Hetzner dev cluster the same day ([ADR-0006](docs/adr/0006-invitations-roles-account-tokens.md)): owners and developers may pick any database access level (decision 126); a grant allows its level and those below (`read` < `write` < `owner`). The tunnel check (`GET /v1/database-tunnel`) also checks the level: the primary needs a role or an `owner` grant. Replaces "every Member picks their own level" of decision 126 | viewers at `read` or none; only owners at `owner` | owners and developers can delete the Database through the API anyway, and migrations from a laptop or CI need `owner`; for a grant, its level is the whole limit |
| 141 | Built 2026-11-17 for roles, 2026-11-27 for grants ([ADR-0006](docs/adr/0006-invitations-roles-account-tokens.md)): a Member's madAuth API key may do what both its scopes (decision 64) and its Member's role or grants allow now, both checked on every request. API keys never manage the Account: invitations, roles, grants, removing Members and Account tokens need a session or `oup`'s access token; leaving needs a session or `oup`'s access token, accepting an invitation a session | an owner's write key may manage Members too (scriptable, like GitHub's `admin:org`); keys that belong to the Account (decision 144) | a key never does more than its Member may, as at Render and Neon, and a role change or removal counts from the next request; a leaked CI key cannot let anyone in. Cost: managing Members cannot be scripted with a personal key |
| 142 | Built 2026-12-01, details in decision 213 ([ADR-0006](docs/adr/0006-invitations-roles-account-tokens.md)): only owners invite, by e-mail address, with a role or grants; one pending invitation per address and Account. The e-mail goes through SES with the control plane's send-only key and links to `https://<platform domain>/invitations#<token>` (32 random bytes, only its hash kept, in the fragment so no server logs it). Accepting needs a signed-in madAuth user whose confirmed address equals the invited one, and a click (a `POST`), so a mail scanner changes nothing; someone new signs up with the address filled in. Expiry 7 days; owners see, revoke and resend (a new token) pending ones; at most 20 e-mails a day per Account and one an hour per address. With `SIGNUP=closed` the sidecar also allows sign-up of an address with a pending invitation (decision 86, Open question 16) | anyone with the link may accept (Railway's invite links); 24 hours (Supabase) or 30 days; developers invite too (Supabase's Administrators); closed sign-up only through `SIGNUP_ALLOW` | a forwarded or leaked e-mail lets no one else in, as at GitHub; 7 days as at Vercel, GitHub and AWS Identity Center; Members are managed in one place. Inviting becomes the way into a closed installation, so a self-hoster needs no allow-list. Cost: someone with another address is invited again; owners of the hosted service can bring in users while it is behind the waitlist |
| 143 | Built 2026-11-17, grants 2026-11-27, madAuth's events 2026-11-24; run on the Hetzner dev cluster 2026-11-18, the events not yet ([ADR-0006](docs/adr/0006-invitations-roles-account-tokens.md)): owners remove Members and change their roles and grants; any Member may leave. The Postgres roles a Member, or one of their API keys, may no longer use are dropped at once: the control plane marks the rows and deletes their Secrets, the Databases operator renders them `ensure: absent` in `managed.roles` for as long as the Database lives (CloudNativePG leaves a role alone once it is not listed); a removal also deletes the database tunnel's pod in each Project where the Member had an `owner` role (retried by the secrets pass within the hour), since that session acts as `app` and outlives its role. The sidecar passes madAuth's `user.deleted` (removes the user's Members everywhere) and `user.api_key_revoked` (drops the key's roles, records the key so no new role is created for it in the minute the API may still accept it) to the control plane's internal API, retrying for up to an hour in memory since madAuth sends an event once | leaving roles in place until the Database goes (ADR-0005 for revoked keys); dropping only on removal, not on a lower role; passing an event on once (lost whenever the control plane restarts); refusing every request of a revoked key at once (a query per API-key request for a minute's gain) | a removed Member keeps no database login, and a revoked key's roles no longer wait for their Database. Cost: the sidecar calls the internal API, so its ServiceAccount is listed for those routes; a user who was the last owner and deletes their madAuth user leaves an Account without an owner (that removal alone skips the last-owner rule), fixed by the operator by hand; an event is lost if the sidecar restarts while it retries. Marked role rows do not count as the caller's role, so a level given back meanwhile gets a new role |
| 144 | Built 2026-11-27, source ranges and the expiry warning 2026-12-01 (decision 214), tested against Postgres in Docker, not yet on a cluster ([ADR-0006](docs/adr/0006-invitations-roles-account-tokens.md); the API and `oup token`, decision 148): an Account token is a named secret owned by the Account, for CI, BI tools and scripts outside the platform, with the developer role or grants, never owner, and attached to nothing: whoever holds it uses it. The secret (`oup_tok_…`) is shown once by `oup token create` or the API, never the dashboard; the control plane keeps its hash and checks it on every request. Expiry required, at most a year, owners warned 14 days before; optional source IP ranges, taken from Traefik; rolling replaces the secret with a 24-hour overlap and keeps name, rights and Postgres roles of its own (decision 126). Owners manage tokens, developers list them. Built without waiting for invitations | restricting a Member's madAuth key with an allow-list by its id; service accounts holding several keys; the names service account, robot, integration, bot, API token | madAuth keys belong to a person and carry global scopes only; a token survives the person who made it leaving and reaches exactly what the tool needs. One named token is simpler than a holder with keys, and a roll keeps a BI tool's saved connection. "Service account" reads as something of a Service; "API token" next to "API key" invites mix-ups. Cost: our own token store, a second kind of caller in every check |
| 145 | (Built as decision 234, [ADR-0024](docs/adr/0024-trust-rules-for-ci.md): tokens with trust rules have no secret and no expiry, GitHub Actions and GitLab.com only, GitHub owners pinned by id.) Designed, built after decision 144 ([ADR-0006](docs/adr/0006-invitations-roles-account-tokens.md)): an Account token may carry trust rules, an OIDC issuer (GitHub Actions, GitLab CI) and the claims a run's ID token must have (repository, branch or environment); `oup` exchanges such a run's ID token for a credential of the token's rights valid 15 minutes, so CI stores no secret | static tokens only; building it together with the static tokens | the way AWS and GCP workload identity federation and npm's and PyPI's trusted publishing take long-lived secrets out of CI; static tokens come first since BI tools and scripts need them anyway |
| 146 | A Service's pods get `terminationGracePeriodSeconds: 120`; one with a port also a `preStop` `sleep` of 5 s (the kubelet's sleep action, GA since Kubernetes 1.34); since 2026-12-31 the platform's own replicas that serve HTTP, the control plane, the dashboard and madAuth with its sidecar, have the same sleep (the Functions runner had it already), and the control plane 40 s to stop | the defaults (30 s, no preStop); an exec `sleep` in the image; a grace period per Service in the API, as Render's shutdown delay; blue/green Deployments | SIGTERM and the removal from the endpoints happen at once, and Traefik learns of the removal a moment later: without the sleep a POST that reaches an old pod in that moment is a 502 (only GET and HEAD are retried, decision 93), and an app that exits at once drops its requests. The kubelet's sleep needs no `sleep` binary, so it works in distroless images and under gVisor. 120 s gives a worker time to finish its job and an app time to drain on SIGTERM; Traefik's `readTimeout` (60 s) limits only how long the request takes to arrive, not how long the answer takes. An idle app exits at once. Measured on the dev cluster (2026-11-24, 2 replicas, 20 concurrent POSTs through a Route, an app that drains on SIGTERM): with the defaults every rollout lost 116 to 240 POSTs (502 and 504) within 1.5 s, with these settings none in three rollouts; a 50 s request during a rollout was a 502 after 42 s with the defaults, and a 100 s one finished with these. An upload that took over 60 s was cut (499) with or without a rollout. Costs: an old pod is billed until it stops, holds its node's memory meanwhile, and a node drain waits for it; every existing Service rolls once when this operator ships. Blue/green gives no mixed versions and instant rollback, but doubles the pods of every deploy and still needs the sleep |
| 147 | Grants are managed one per call: `PUT /v1/accounts/{id}/members/{id}/grants/{database id}` with `{access}` (201 new, 200 changed) and `DELETE` the same, owners only, never with an API key; Members are listed with their grants (Database and Project with names), and `PATCH …/members/{id}` takes `role: null`. `oup member grant <email> read\|write\|owner --database <name> [--project]`, `oup member revoke <email> --database <name>`, `oup member role <email> none`; `oup member list` shows grants as `project/database:level`. A grant kept while the Member has a role changes nothing until the role goes | the whole set of grants on the Member in one `PATCH` (atomic with the role, as Google Cloud IAM's `setIamPolicy`); `oup pg grant`/`revoke` from the Database's side (like SQL `GRANT` and `heroku access:add`) | one row per call never loses another owner's concurrent change without an etag, and Account tokens get the same path under `/account-tokens/{id}/grants`; one noun for access keeps roles and grants together (decision 135), and `--database` leaves room for Buckets. Cost: a role and grants change in separate calls; the CLI's order (grant first, then the role) keeps access from lapsing, an API client's need not |
| 148 | Account tokens are managed at `/v1/accounts/{id}/account-tokens`: `GET` (owners and developers, also with an API key), `POST {name, role?, expiresAt}` → 201 with the `secret`, `PATCH {name?, role?}`, `POST …/{id}/roll {expiresAt}` → the new `secret` and `previousSecretValidUntil`, `DELETE` (revoke), and grants at `…/{id}/grants/{database id}` as for a Member (decision 147); changes by owners with a session or `oup login` only. `expiresAt` is required, in the future and at most 365 days away, also in `oup`. Only the SHA-256 of each secret is kept, one row per secret, so a roll keeps the old one for 24 hours (never past its expiry) and also brings back an expired token. A revoked token's row stays, marked; the cleanup pass marks the Postgres roles of expired tokens. A token gets its own Account from `GET /v1/accounts`, with its role. `oup token list`, `create <name> --expires <90d\|date> [--developer]`, `role <name> developer\|none`, `grant`/`revoke <name> … --database <name>`, `roll <name> --expires …`, `delete <name>`; `create` and `roll` print the secret alone on stdout, the rest on stderr | deleting a revoked token's row; an optional expiry with a default (GitHub's 30 days, Fly.io's 20 years); a hash with a salt or a slow KDF; printing the secret in a sentence; managing tokens on the dashboard now | a deleted row would take its Postgres roles' rows along by the foreign key, and CloudNativePG leaves a role alone once it is no longer listed, so the roles would stay in Postgres for good; a required expiry makes every token's end a choice, as the design asks; a secret of 32 random bytes cannot be guessed from its hash, so a fast hash suffices and keeps the lookup per request cheap; a secret alone on stdout pipes into `gh secret set` or a password manager without passing the screen; the dashboard has no Members page either, and its JavaScript would never show a secret anyway (decisions 127 to 129). Cost: revoked rows and their names are kept (the name is free again for a new token); expiring needs the cleanup pass to drop roles, up to 30 s late, while the tunnel already refuses the token |
| 149 | Every install generates a cluster id once (`<date>-<random>`, or `CLUSTER_ID`, e.g. `production`), recorded next to the layout in `openupstream-system/cluster-layout`; every Database's backups go to `s3://<bucket>/<cluster id>/project-<id>/db-<id>/` (`backup.prefix` in the DatabaseConfig, `BACKUP_PREFIX` for the control plane, whose cleanup deletes only inside it, plus the same path without it, where a Database deleted before still keeps its archive; ids are UUIDs, so that path is never another cluster's). A cluster installed before gets an id when an install step next runs. Rolled out on the Incus dev cluster 2026-11-27 (id `20261127-7d3198`): both platform Databases archive WAL again and an on-demand base backup of each completed | a bucket per cluster; emptying the platform Databases' folders on install; leaving it documented as a dev-cluster limitation | the platform Project's Databases have fixed ids, so every cluster and every reinstall archived them to the same folder and Barman refused with `Expected empty archive`: their backups never worked on a dev cluster, a failed-over old primary could not rejoin, and production sharing the bucket would have met the dev clusters' archives. A prefix per install fixes all of it without new buckets or credentials and keeps the control plane's cleanup inside its own cluster. Cost: an existing cluster's Databases start a new, empty archive (no point-in-time recovery into the time before; a base backup from the next scheduled one); the path no longer says which cluster it is unless `CLUSTER_ID` was chosen; restoring a Database from another cluster's backups needs that cluster's id |
| 150 | Sites are read from the nodes' labels, never named in code ([ADR-0007](docs/adr/0007-sites-from-node-labels.md)): a node's Site is its zone label; `openupstream.io/compute-site=true` marks compute Sites (what Databases, Services, Jobs and the platform's pods select on), `openupstream.io/default-site=true` the one default Home site, the annotation `openupstream.io/site-description` where a Site is. A node gets its labels when it joins (k3s `--node-label`, the description by `kubectl annotate`) from its node setup, the only writer; the install only checks them and refuses `multi-node` with fewer than two compute Sites or three Sites in all (any number beyond that), and two alerts check them while the cluster runs. A Database keeps two instances in two compute Sites, what ran once per compute Site runs `min(2, compute Sites)` times, Garage and Loki keep `min(3, Sites)` copies. The control plane lists the nodes (30 s cache), serves `GET /v1/sites`, checks `homeSite` against it and fills in the default, also for the platform's own Database rows; `home_site` keeps only a format check; SDK 0.6.0 drops `COMPUTE_SITES` and adds `listSites`, the CLI has `oup sites`, and the dashboard shows each Site with its description. Changes decisions 112 and 137 (their Site names are now defaults) and amends ADR-0002 | the Site list as install configuration in a ConfigMap passed to the control plane; the install writing the labels from variables (a second writer); the Sites in the control plane's Postgres (a second copy: the scheduler reads only node labels); an admin API writing labels (needs `patch` on nodes); the zone lists templated into the manifests at install; installer-set descriptions over fixed ids; one Database instance per compute Site; platform replicas one per compute Site | a self-hosted installation names its Sites after its own places instead of our providers (the Incus cluster's VMs were called `hetzner-fsn1` and `ovh-lim`); the nodes are what Kubernetes schedules on anyway, so no Site can be listed that has no node, and one node label replaces a dozen zone lists. Two instances and two replicas keep billing, capacity and memory as they were while surviving one Site failure; more instances per Database stay open (Open question 28). Costs: the list is runtime state, so a Site whose nodes are all deleted leaves it, and creating or changing something in it is refused; the control plane needs `list` on nodes and answers 503 when it has never read them, and a fresh install's first start needs them, to seed the platform's Database rows; an existing cluster needs two `kubectl label` commands once (`docs/self-hosting.md`); a node that joins without its labels gets no customer pods until the alert is acted on; breaking for SDK users of `COMPUTE_SITES` Amended by decision 153: the alerts come from the control plane's Site checks, the taint is `quorum-only` Amended by decision 155: descriptions are the control plane's |
| 151 | Each Database instance requests CPU in proportion to its memory, 250 millicores per GiB (`databaseCpuMillicores` in the SDK, rounded up: 63m at the 256 MB floor), with no CPU limit and no CPU field in the API; the memory limit stays the request. The room check for a create or a memory grow counts each node's free CPU (allocatable less pods' requests) as the memory whose share it covers. Billing is unchanged: CPU-seconds as measured (since decision 195 a Database's CPU is in its memory price) | no CPU request (until now: the lowest CPU weight on a busy node, below every Service, whose requests equal their limits, decision 93); request equal to limit with a `cpu` field per Database, as for Services and as CloudNativePG advises (Guaranteed QoS); a `cpu` request field without a limit; the ratio read from the nodes at runtime | Postgres slowed down exactly when its neighbours were busy. A fixed ratio to memory is how Neon (1 vCPU per 4 GB compute unit), Supabase and RDS size Postgres, so the customer keeps one size to choose; 250m per GiB is the ratio of the compute servers (8 cores, 16 threads, 64 GB, decision 119), so CPU and memory fill a node together. Without a limit nothing throttles checkpoints, autovacuum or bursts of queries. A constant, not the nodes' own ratio, so adding a node never changes every Cluster and restarts every Database. Costs: rolling the change out restarts every Database once (one write pause of about 12 s each, as a memory resize), with no room check: on a node whose CPU Services have already requested, a restarted standby stays Pending (`Insufficient cpu`) and its Database runs without a standby, so check each compute node's free CPU (`kubectl describe node`) against its Databases' shares before deploying (only dev clusters exist so far); the thread count is that of the servers considered, to be confirmed when they are ordered; the PgBouncer Pooler still requests no CPU, so the connection path keeps the lowest weight on a busy node (since decision 194: 25m per PgBouncer); fewer Databases fit on a node once its CPU requests fill up with its memory; reserved but idle cores are not billed (as for Services, open question 23); a customer cannot buy more CPU without more memory; a node with fewer threads per GB than the servers fills by CPU before memory; without a limit a busy Database takes idle cores a Service could have burst into, though no Service has room to burst (its requests equal its limits; since decision 192 Services and Jobs burst too, to twice their CPU) |
| 152 | A Database is resized with as little downtime as the platform can give, in two steps (Build order 6), both built. Step 1: a grow of memory (and of the CPU share that follows it, decision 151) is a Kubernetes in-place pod resize, through CloudNativePG 1.31's `resourcesUpdateStrategy: inPlace`, with no restart and no switchover; `shared_buffers` keeps its value on a grow and moves to a quarter of the memory when less memory restarts the instances (with a new image too was the plan: left out, see the costs). The CRDs and the dev clusters are on 1.31.0-rc1 until 1.31.0 is released. The operator's pass lists the Clusters (a new `list` permission) to give a running one the `shared_buffers` it has, and the API says `resizing` until every instance's Postgres container reports the row's memory. Measured on the dev cluster (2026-11-28, k3s 1.36): 512 MB to 2 GB and 1 to 2 GB with a client holding one connection through the Pooler and one connecting anew for each write, no failed write, no gap, the same pods, the limit in the cgroup about 1 s after the operator's pass; 2 to 1 GB restarted both instances, `shared_buffers` went from 128 to 256 MB, writes paused 14 s with 26 failed and the held connection was dropped, which is what step 2 is for. Step 2: the restarts that remain (a shrink, a new image) run behind the paused Pooler. CloudNativePG keeps restarting the primary in place and in its own time; the Databases operator's restart guard sees its phase (`Primary instance is being restarted …`, looked for every 3 s), sets the Pooler's `paused`, so PgBouncer holds the clients' connections and queues their queries, and resumes it when the primary's new pod has the primary's label and is Ready (looked for every 250 ms), or after 60 s. Measured (2026-11-28, 1 GB to 512 MB through the API): the Pooler paused 14 s; a client holding one connection and one connecting anew for each write waited 16 s and lost no write, where the same shrink without the guard dropped the connection and failed 26 writes; with a 2 s connect timeout a client failed 6 times. A grow was not paused, and a Pooler left paused was resumed when the operator restarted. A failback is a switchover from the runbook, which pauses the Pooler by hand (10 s, no failed write) | today's rolling restart for every memory change (decision 110: one write pause of about 12 s, with errors); a switchover per resize (8 s, the primary leaves its Home site); the paused Pooler alone on CloudNativePG 1.30 (every grow still restarts); for step 2, pausing and switching over to the standby (measured: 10 s instead of 16 s, but the primary leaves its Home site until a second switchover, CloudNativePG must wait for us in `supervised` mode and the operator must write the Cluster's status); the operator starting the restart itself; a watch on the Clusters instead of a list every 3 s; restarting behind the paused Pooler right after each grow to apply `shared_buffers` (a stall on every grow); a command for the customer to apply `shared_buffers` (can follow); waiting for 1.31.0 and building step 2 first; another pooler (PgDog, Supavisor, Odyssey); separate storage and compute (Neon) | a grow is what a customer does under load, when seconds of failed writes hurt most. Kubernetes resizes a running pod since 1.33 (stable in 1.35; the clusters run 1.36) and CloudNativePG 1.31 uses it ([its PR 11116](https://github.com/cloudnative-pg/cloudnative-pg/pull/11116)); the other operators read about (Crunchy, Zalando, KubeBlocks, StackGres) restart or switch over. Postgres cannot change `shared_buffers` without a restart, and the added memory works at once as the kernel's page cache; Neon keeps `shared_buffers` fixed for the same reason. PgBouncer's `PAUSE` is how [PlanetScale](https://planetscale.com/docs/postgres/connection-resilience) and [Percona's operator](https://docs.percona.com/percona-operator-for-postgresql/3.1.0/pause-pgbouncer.html) hold clients through a planned switch; CloudNativePG has the `paused` field but leaves the sequence to the user. The room check already asks for the extra on the nodes holding the instances, which is what an in-place resize needs. Costs: a release candidate until 1.31.0; upgrading the CloudNativePG operator from 1.30 restarts every Database once (its pods lose the automatic ServiceAccount token mount; from its upgrade notes, not tried: the dev cluster was installed with 1.31); the outcome of the operator's pass now depends on what it reads from Kubernetes, and a pass that cannot list the Clusters applies none of them; the operators' image must be deployed after CloudNativePG 1.31 and its CRDs, since a 1.30 CRD has no `resourcesUpdateStrategy` and the apply of every Cluster would likely be refused (the install's order; on a running cluster `operators.sh` before `platform.sh`); `shared_buffers` does not catch up with a new image, although that restarts the instances too: CloudNativePG refuses an image and a configuration change in one update where the primary is switched over, and whether it does where it is restarted in place, as here, is not tried; the API lists a Database's pods on every read of its state; a resize the node defers leaves the Database `resizing` until there is room, which the alert `DatabaseMemoryResizePending` reports (decision 158); a grown Database has smaller `shared_buffers` than a new one of its size until a restart, and the customer cannot force it; a shrink still restarts (CloudNativePG recreates the pod when the memory limit goes down); behind a paused Pooler direct connections (the `owner` tunnel, `LISTEN`) still drop; a transaction still running 30 s after the pause is cut off by the primary's shutdown, as before; clients wait about 16 s instead of failing, and one that waits less (a short connect or statement timeout) fails as before; holding connections needs the `app` password to be ours (decision 156), so a Database from before and the platform's own two still lose a connection when the Pooler resumes; reacting up to 3 s late costs nothing while the primary waits for its connections (its smart shutdown timeout of 30 s is what the guard relies on), resuming late is the stall; one list of all Clusters every 3 s (a watch once there are many), and between two lists one read of its primary's pod every 250 ms for each paused Database; while the operator is down a restart is not paused, and a Pooler it paused stays paused until it is back (it runs once; PgBouncer gives up on a queued query after 120 s); the operator may now read pods and list Poolers; an in-place restart of Postgres inside its pod (a changed parameter) is handled by the same guard but was not tried |
| 153 | The control plane checks the nodes' Site labels with the install's rules (`siteProblems`, every 30 s from the node list it already reads) and serves them as `openupstream_site_problem{problem, node, site}` on `METRICS_PORT` (8083, only Prometheus may reach it), one alert per rule (`NodeWithoutSite`, `NodeNeitherComputeNorQuorum`, `NodeComputeAndQuorum`, `SiteMixedCompute`, `SiteMixedDefault`, `DefaultSiteMissing`, `DefaultSiteNotUnique`, `DefaultSiteNotCompute`, `ComputeSitesBelowTwo`, `SitesBelowThree`, and `SiteChecksStale`), and at `GET /v1/admin/nodes` with every node for a caller with madAuth's role `admin`, signed in; the dashboard's "Sites & nodes" page (`/nodes`) shows it with the fix for each problem. The taint is renamed `openupstream.io/quorum-only` ([ADR-0008](docs/adr/0008-site-checks-in-the-control-plane.md)) | the alerts `SiteNodeWithoutRole` and `DefaultSiteNotOne` on kube-state-metrics' node labels; the dashboard showing Alertmanager's firing alerts; a madAuth role `operator` of its own; the taint names `no-compute` and `third-site` | those two alerts missed a node joined with no labels at all and half the install's rules, and an alert reaches only whoever reads its receiver; one implementation feeds the page and the alerts, so the rules exist twice (bash for the install, TypeScript) instead of three times. A madAuth admin can grant any role, so a role of its own protects nothing. Costs: no checks while no control plane runs, which the install's check prevents; a third port |
| 154 | (Since decision 189 a new Postgres server gives `CONNECT` only to `oup_connect_<name>` per Database and to `oup_admin`, and makes nothing a member of the predefined roles; this decision's rule stays for servers from before.) (Since decision 173 the same SQL also makes the group roles `oup_connect`, `oup_read` and `oup_write` and lets the owner grant the last two.) The predefined roles `pg_read_all_data` and `pg_write_all_data` get `CONNECT` on the application database when a Cluster is created (`postInitApplicationSQL`, next to pgvector) | `CONNECT` for `PUBLIC` again; a CloudNativePG `Database` resource with `permissions` per role; granting each caller's role as it is created | CloudNativePG 1.31 revokes `CONNECT` from `PUBLIC` on the databases it creates, and a caller's `read` or `write` role (decision 126) is only a member of those predefined roles, so on a new Database it was refused with `permission denied for database` (`owner` roles inherit from `app`, which owns it). One statement at bootstrap covers every such role, now and later, where a `Database` resource would be a fifth object per Database with a list to keep in step with the roles, and CloudNativePG runs no SQL after bootstrap. Tried on the dev cluster (2026-11-28): `PUBLIC` cannot connect, a member of `pg_read_all_data` connects and reads, a role without it is refused. Costs: any role put into those predefined roles may connect, which only our roles are; a restored Database keeps its source's privileges, so one whose source was created by 1.31 before this change would lack the grant (no such Database exists) |
| 155 | A Site's description is stored in the control plane's Postgres (`site_descriptions`) and set by the installation's admins on the "Sites & nodes" page (`PUT /v1/admin/sites/{id}`, any Site with a node); the annotation `openupstream.io/site-description` is gone. Site ids are permanent: the Incus scripts default to `site-1` … `site-3` (VMs `oup-site-1` …), a single node to `site-1`, and the docs say to choose ids once ([ADR-0009](docs/adr/0009-site-names-in-the-control-plane.md)) | the page patching the annotation (needs `patch` on nodes and an admission policy); only showing the `kubectl annotate` command; defaults named after production's providers or the host machine | labels say where things run and belong to the node setup; a name is display text and belongs with everything else people edit through the API, so the control plane keeps read-only access to nodes. A name survives its Site's nodes being replaced. An id is in labels, rows, placement rules and Garage's layout, so it cannot follow a move: a default that names a place is wrong wherever the scripts run elsewhere. Costs: a table and an admin endpoint; renaming an id stays unsupported |
| 156 | The control plane generates the `app` user's password of a new Database, seals it with the Project's data key (`databases.app_password`, written in the row's own insert, so the operator never sees the Database without it) and writes two Secrets from it in the secrets pass and right after the create: `db-<id>-app` with the password, under the name CloudNativePG gave its own, and `db-<id>-app-scram` with its SCRAM-SHA-256 verifier, salted from the Database's id; the row tells the operator (`appCredentials`), and the Cluster names the verifier Secret as its application Secret (`bootstrap.initdb.secret`). Both Secrets go with the Database | CloudNativePG's generated password (until now); the same with `cnpg.io/passwordPassthrough`; a `cert` rule in `pg_hba` for the Pooler's client certificate, mapped to every role; the operator deriving the verifier from CloudNativePG's Secret; setting the old verifier again with SQL after each restart; a fix in CloudNativePG; found afterwards in CloudNativePG's own issue and not tried here: Services logging in as a managed role that is a member of `app` (a managed role's applied password is recorded in the Cluster's status, so it is not set again; it would change the user every Service connects as), and the Pooler's `authQuerySecret` with the cleartext password (deprecated) | CloudNativePG's instance manager sets the password from the application Secret whenever an instance becomes primary (it remembers the Secret's version only in memory) and encodes a cleartext one with a new random salt, also with pass-through, where Postgres salts it. PgBouncer logs in to Postgres with the SCRAM keys of the client's own login, so after a new salt its next login failed with `password authentication failed`: the client whose query caused it was disconnected and the others got `server login has been failing`, after every restart, switchover and failover. That made holding connections behind a paused Pooler pointless (decision 152). A value that already is a verifier is applied unchanged (`EnsureEncryptedPassword`). Measured on the dev cluster (2026-11-28): the salt changed with a restart and with a switchover, and with neither once the Secret held a verifier; a held connection then survived both. `pg_hba` cannot tell the Pooler from a direct client of the same user, and the operator has no business reading Secrets in every namespace. The control plane already seals and renders the callers' role passwords the same way (decision 126). Costs: one more secret the control plane holds, and a lost key-encryption key now also loses the `app` passwords (the Databases keep running; a new password would have to be set); only new Databases get it: one from before keeps CloudNativePG's password, since its Services already run with it, and the platform's own two are created before the control plane exists; a restored Database gets a password of its own, applied once its restore has finished; between the create and the first Secrets write the Cluster waits for its Secret (49 s to `ready` for the first Database of a new Project on the dev cluster, as before); the verifier's salt is derived, not random, which a salt may be; the passwords must need no SASLprep, which ours (URL-safe base64) do not; CloudNativePG has it as [issue 11676](https://github.com/cloudnative-pg/cloudnative-pg/issues/11676), open since 2026-10-16 and reproduced there on 1.30.0 and 1.30.1, with a fix proposed (skip the `ALTER ROLE` when the stored verifier still matches the Secret) and no release yet: once one has it, CloudNativePG's own password would do again, also for the Databases from before and the platform's own |
| 157 | Every Database has a read URL: a second Pooler of type `ro` (`db-<id>-pooler-ro`) to its standby, given to the Project's Services and Jobs as `DATABASE_READ_URL_<NAME>` and `DATABASE_READ_URL` and returned by the API as `readConnection` (SDK 0.9.0). It is for the second of two uses, the first being to read and write on the primary: queries that must not load the primary and may read data a moment old. While no standby is ready it fails (a new connection within about a second, a queued query after 30 s), and its connections to Postgres live 30 s. No new instances and no change to what a Database costs | CloudNativePG's `r` target, any instance (never empty, but half the reads stay on the primary); `ro` with a fallback to the primary while no standby is ready, switched by the operator (as Aiven's reads fail over to the primary); a URL per Site, or one that leads to the instance in the pod's own Site (Kubernetes' same-zone routing); further read replicas per Database, billed per instance, as [Render](https://render.com/docs/postgresql-read-replicas), [Supabase](https://supabase.com/docs/guides/platform/read-replicas) and Crunchy Bridge do; reads routed by themselves | the standby is paid for and answered nothing. [Aiven](https://aiven.io/docs/products/postgresql/howto/create-read-replica) lets a plan's standby answer reads the same way, and everyone gives the application a second connection string and leaves the choice of query to it. Failing keeps the one promise the URL makes, also while a Database runs on one instance after a failover, when a heavy report on the primary would hurt most; an application that wants its reads to survive that uses `DATABASE_URL` then. A URL per Site reads as the primary in the Home site, and a Service with pods in both Sites has one environment for all of them. Measured on the dev cluster (2026-11-28, figures in the Postgres section): reads only from the standby, 20 to 130 ms behind a writer writing every 100 ms, the primary's writer untouched by all of it. Costs: every read crosses to the other Site, a round trip not yet measured for the servers (decision 119); reads are behind the primary, so not for reading back one's own write; for about 35 s after a failover or switchover the instance that became primary still answers reads (PgBouncer keeps a connection until it is 30 s old; without that limit, for up to an hour); the read URL is down for as long as a Site is, since CloudNativePG cannot build a standby anywhere else; a query waits up to 30 s before it fails, and a restart of the standby longer than that fails reads instead of delaying them; connections are opened anew every 30 s, across Sites; two more PgBouncer pods per Database, which request no memory or CPU (as the first two; since decision 194 25m CPU each) and whose CPU seconds are metered to the Database like the first two's, so "no change to what a Database costs" holds but for those; the 30 s in the queue also count the wait for a free connection in the pool, so with more reports at once than the pool has connections a read can fail although the standby is up; rolling it out restarts every Service once, for the new variables; a single node has no standby, so the URL never answers there: the variables and `readConnection` name a Service that does not exist, and a client gets a name-resolution error (`docs/self-hosting.md`); more read capacity than one standby needs further instances (Open question 28); Services' environment was checked in tests only, not on the cluster |
| 158 | The alert `DatabaseMemoryResizePending` fires when an instance's Postgres container has run for 10 minutes with another memory limit than its pod asks for: `kube_pod_container_resource_limits` (kube-state-metrics, what the pod asks for) against `container_spec_memory_limit_bytes` (the kubelet, what the container runs with). For the second metric the monitoring's values restate the chart's relabelings for the kubelet's container metrics, with the rule that drops every `container_spec_*` narrowed to the other five | the kubelet's `kubelet_pod_pending_resizes{reason="deferred"}`, which is scraped already; a metric of the control plane's for every Database that reads `resizing` too long; the kubelet's metric as a second alert | a grow the API accepted that its node has no room for (two requests took the same room) is deferred by the kubelet with no time limit: the pod keeps its old memory, CloudNativePG calls the Cluster healthy, and the row and the bill have the new size, with nobody told. Provoked on the dev cluster (2026-11-28) by filling the standby's node between the API's check and the operator's pass: the pod read `PodResizePending`, reason `Deferred`, the API `resizing`; the rule matched that pod alone, fired after its 10 minutes, and cleared once the room was back and the resize went through. The kubelet's own metric showed it as well, but names only the node, not the Database, and is marked alpha. Comparing the two limits needs no new code and also shows a resize that hangs for another reason. Costs: the chart's list of relabelings is copied, so it must be compared again when the chart's version changes; one more series per container (248 on the dev cluster); the alert reaches the operator of the platform, not the customer, who sees `resizing`; an infeasible resize is not this alert's: CloudNativePG recreates such a pod, which stays Pending and is `DatabaseMissingStandby`'s |
| 159 | Functions: a Route may target a Function, a `wasi:http/proxy` component (WASI 0.2) of the Project, which answers each request itself and reaches the Project's Buckets and Services it names as origins (`http://<name>/`) and public internet addresses; one shared runner of our own (`function-runner/`, Rust on wasmtime) serves every Project's Functions, a fresh instance per request with a memory limit, a CPU budget in 1 ms epoch ticks and a deadline, WASI without files and sockets, outgoing addresses checked after the DNS lookup, its pods under gVisor and reached only from Traefik ([ADR-0010](docs/adr/0010-functions.md)) | declarative rules per Route or Garage's website rules; a runner pod per Project (Node.js, Go or Rust); an http-wasm middleware in Traefik; V8 isolates (workerd); Envoy with proxy-wasm; wasmCloud | any CloudFront Function or Lambda@Edge case gets a home, ported to any language that builds a component, ProjectMatch's routing function first; a pod per Project costs 135-230 MB of node memory with gVisor's 64 MiB each, a shared runner about 1.5 MiB per distinct component; Traefik loads plugins only at startup; workerd is no sandbox on its own; proxy-wasm has no per-request CPU budget. Costs: Rust as a second language, and one process holding every running Function's Secrets |
| 160 | Every group of pods that must stay up while a node drains gets a PodDisruptionBudget with `maxUnavailable: 1` and `unhealthyPodEvictionPolicy: AlwaysAllow`: each customer Service with two or more replicas (`svc-<id>`, written and pruned by the Services operator), the control plane, dashboard and madAuth (next to their Deployments), Prometheus, Alertmanager and Loki (chart values), CoreDNS and the CloudNativePG operator (`infra/dev-cluster/operators.sh`). Databases keep CloudNativePG's own (`enablePDB`, on by default), which switch a primary over when its node is cordoned. Built and run on the Incus dev cluster 2026-11-28: the Services operator writes and prunes its budgets, and a drain kept one of two replicas running | none; `minAvailable: 1`; a budget for single replicas too | without one, a drain may stop the second replica while the first one's replacement is still starting; `minAvailable: 1` blocks the drain of a single replica forever, `maxUnavailable: 1` never does; `AlwaysAllow` lets a crash-looping pod go, so no customer's broken Service blocks a node's maintenance ([Kubernetes: disruptions](https://kubernetes.io/docs/concepts/workloads/pods/disruptions/)) |
| 161 | A Service's rollout is `overlap` (the default, as today: the new pod starts before the old one stops) or `stopFirst` (Kubernetes `Recreate`: the old pods stop, then the new ones start, so seconds of downtime per deploy and per node maintenance), a field of the Service in the API, CLI and dashboard. Built 2026-12-01 (`rollout` in the API and SDK, `oup service deploy --rollout`, the dashboard's form). It holds for rollouts, and for node maintenance through the runbook's restart of single replicas before the drain; when a node fails, the replacement can start while the old pod still runs, as for every Deployment | overlap only, with the app's own lock where it must run once; stop first by default for single replicas; a StatefulSet, which never starts a pod before the old one is gone but does not replace a dark Site's pod until its node is deleted, so a stopFirst Service would stay down through a Site failure (decision 46) | overlap is not slower than stopping first: the old pod's shutdown (up to 120 s, decision 146) runs after the new one is ready. But some apps must never run twice, such as a bot polling one chat or a scheduler without a lock; as [Fly.io](https://fly.io/docs/reference/configuration/) (`strategy = "immediate"`), [Railway](https://docs.railway.com/reference/deployments) (overlap seconds) and [Heroku](https://devcenter.heroku.com/articles/preboot) (Preboot) let a customer choose |
| 162 | (Built by decisions 220 and 221, which change one part: a new server gets the major its customer picks, by default the newest past its first minor release, not always the newest.) A Database's Postgres major version is shown in the API, CLI and dashboard with the newest one offered, and is upgraded only when the customer asks (a button, an API call), by CloudNativePG's offline in-place upgrade (`pg_upgrade --link`); new Databases get the newest major; minor versions follow the platform's image without asking (decision 110). Backups of the new major go to a folder of their own, with a base backup right after. Before a major's end of life (PostgreSQL supports each for five years) customers are told months ahead in the dashboard and by e-mail, then upgraded in an announced window. Designed, not built | upgrading majors without asking; logical replication into a new Database (online, but new connection details and more moving parts); end-of-life majors kept with a warning, or for a surcharge like [AWS RDS Extended Support](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/extended-support.html) | a major upgrade means minutes of downtime and can change behaviour, so the customer picks the time, as on [Supabase](https://supabase.com/docs/guides/platform/upgrading) and [Heroku](https://devcenter.heroku.com/articles/heroku-postgres-version-support), which also upgrade after notice at end of life; carrying two or three majors keeps the images and CloudNativePG versions we support few, and no Database runs without security fixes ([PostgreSQL versioning policy](https://www.postgresql.org/support/versioning/)) |
| 163 | Platform updates reach a running installation without downtime: our own components roll one pod at a time, a release's migrations work with the release before it (expand, then contract in a later release), and nodes are updated in place, one at a time, by `docs/runbooks/node-maintenance.md` (first run 2026-11-28, without the update itself), never reinstalled | maintenance windows with downtime; migrations as a separate step before the rollout; replacing nodes with new ones (immutable images) | old and new replicas share one Database during a rollout; replacing a node needs a spare server per Site and a new copy of every Database volume on it, while an in-place update keeps the volumes and needs only the moves the failover test already proves |
| 164 | The installation's admins see the platform Account's Project read-only: `GET /v1/admin/platform` (madAuth's role `admin`, signed in; no API key, no Account token, like the other admin routes) returns its Database rows, each with its state as a customer's, `failedOver` (CloudNativePG's current primary outside the Home site) and its instance pods with their Site, and the Deployments `control-plane`, `madauth` and `dashboard` with their state (`running`, `deploying`, `degraded`, `down`, `absent`, `unknown`), replicas and pods with their Site, all read live from Kubernetes with the reads the control plane's ClusterRole already has; the dashboard's "Platform" page (`/platform`) shows it next to "Sites & nodes" with no buttons. SDK 0.10.0 adds `getPlatform` | admins as Members of the platform Account (the Project's ordinary pages); keeping the platform Project hidden | as Members, one wrong click on the ordinary pages could delete the control plane's or madAuth's Database, and every write route would have to guard the platform Project; hidden, a self-hoster has to leave the dashboard for `kubectl` to see whether the platform's own Databases are healthy. Costs: one more admin endpoint and page, and changes to the platform go through the install and the runbooks as before |
| 165 | CORS rules of a Bucket are set through the S3 API (`PutBucketCors`, `GetBucketCors`, `DeleteBucketCors`) with the Bucket's own key, in S3's syntax, and kept by Garage alone. For that the key is an owner of its bucket in Garage, which changes decision 81's read and write only. An owner may do two more things there, delete the bucket and change its website settings: nginx in front of Garage (decision 134) refuses both, as they stay the control plane's (decisions 82 and 84). Buckets from before get owner from the cleanup, marked in `buckets.key_is_owner` | a CORS setting of the Bucket in our API, written through Garage's admin API (`UpdateBucket`, `corsRules`), with the key left as it was; both; owner keys without the guard | browsers upload straight to a Bucket with presigned URLs only if its CORS rules allow their origin, which nothing could set (found porting ProjectMatch, 2026-11-28). Customers get what every S3 tool, SDK and Terraform provider already speaks, as on Hetzner, R2, B2 and Spaces; one store, so nothing drifts, and `oup` or the dashboard can show and set the same rules later through the admin API. Costs: the guard is part of what keeps a Bucket's row and its bucket together, so its rules are tested (`infra/dev-cluster/scripts.test.mjs`) and match the request as sent, refusing bucket-level requests with a percent-encoded query key, and an update must restart nginx with them before the control plane makes keys owners: `garage.sh` rolls Garage's pods when nginx's configuration changes and runs before `platform.sh`; Garage's own behavior reaches the customer (origins match exactly or as `*`; documented in the Buckets guide) |
| 166 | Customer containers run under gVisor only; there is no RuntimeClass that gives a pod a virtual machine of its own ([ADR-0011](docs/adr/0011-gvisor-stays-no-vm-per-pod.md)) | Kata Containers with Cloud Hypervisor or QEMU as a second RuntimeClass a Service or Job may choose; runc with user namespaces | measured 2026-11-28 with ProjectMatch's 29 Playwright tests (2 CPUs, 3 GiB): without nesting runc 49–50 s, gVisor 65–67 s, Kata 86–87 s, and nested in the Incus dev cluster 52–54 s, 75–76 s and 105–110 s, QEMU like Cloud Hypervisor. Kata starts plain processes twice as fast as gVisor but a browser slower, holds a pod's whole memory limit plus several hundred MB on the node where gVisor takes 50-60 MB, and adds a guest kernel, a guest image and a hypervisor to keep patched. Costs: a browser runs about a third slower than without a sandbox, and software gVisor cannot run has no place |
| 167 | Built 2026-11-28 ([ADR-0012](docs/adr/0012-keys.md); settles the key part of Open question 8): Keys, a ninth product. A Key is a symmetric key of a Project (AES-256-GCM, versions added by `rotate`) whose material stays in the control plane's Database under the Project's data key; Services and Jobs encrypt and decrypt at most 4096 bytes per call through the key API, a third port of the control plane, with an optional authenticated context. A deleted Key is kept 7 days and can be restored | Secrets limited to named Services with a key pair of the customer's; a Key Resource that hands the private key to granted Services; key pairs with the public key in the app; AWS KMS from the Service | with the key in a Service's environment, whoever takes over that Service keeps it and nothing records its use; the control plane already holds the envelope and runs in two Sites; symmetric calls are what the first customer's code does today |
| 168 | Built 2026-11-28, run on the Incus dev cluster the same day ([ADR-0012](docs/adr/0012-keys.md)): a grant (decision 139) may name a Service or a Job as its holder and a Key as its Resource, at `encrypt`, `decrypt` or `both`. A Service or Job with a grant gets a ServiceAccount bound to no role and a projected token for the audience `openupstream-keys`, valid an hour, checked by the key API with a TokenReview (as decision 53); the egress policies allow the control plane's pods on the key API's port. An exception to decisions 93 and 104 | an Account token in the pod, as a Secret; a fixed token per Service in its environment; the caller's pod address | nothing for the customer to store or roll, a stolen token expires within the hour and ends with its pod, and no secret that every Service of the Project would receive |
| 169 | (Since decision 232 equal calls within a minute are one record with their number.) Built 2026-11-28, run on the Incus dev cluster the same day ([ADR-0012](docs/adr/0012-keys.md)): every call of the key API, allowed or refused, is recorded for 30 days in the control plane's Database (time, Key and version, Service or Job, operation, outcome, context; never plaintext or ciphertext) and read with `GET …/keys/{id}/calls` and `oup key log`; a Service or Job may make 20 calls a second per Key on each control plane replica, and calls above that are counted per minute instead of recorded | counts and last use only; no record | after a Service was taken over the customer must be able to see what was decrypted; the limit bounds both the damage and the writes. Contexts are stored, so they are personal data the platform processes |
| 170 | Built in the control plane, the operators, the sdk and `oup` and the dashboard (Build order 11; narrowing ProjectMatch's install is under way in its repository) ([ADR-0013](docs/adr/0013-a-container-gets-what-its-definition-names.md)): a container gets the Secrets and Variables its definition names. A Service and a Job each have `secrets` (names of the Project's Secrets, each an environment variable) and `variables` (plain settings, shown by the API); the environment is those and what the platform sets, with no project-wide option. The control plane writes one Kubernetes Secret per Service and Job (`svc-<id>-env`, `job-<id>-env`) in place of `project-secrets`, with a version of its own, so a changed Secret restarts only the Services that name it. A definition cannot name an unknown Secret, a named Secret cannot be deleted, names starting with `OUP_` are refused, and a definition without Secrets gets no Kubernetes Secret; the control plane deletes one with its Service or Job. `--secret`, `--env` and `--env-file` on `oup service deploy` and `oup job deploy` state the whole environment, `--add-secret`, `--remove-secret`, `--set-env` and `--unset-env` change one entry. The migration names all of a Project's Secrets on its existing Services and Jobs. Replaces decision 91's "every Service of the Project gets all of them" | project-wide Secrets with an optional limit to named Services; scoped by default with a flag for project-wide; the binding on the Secret (`oup secret set NAME --service api`) | porting ProjectMatch put its scraper's site logins into the public API's environment and the sign-in signing key into the container of a browser that reads third-party pages; one rule, so a definition says everything its container can see; Keys already grant per Service (decision 168); the same fields carry plain settings, which had to be Secrets, and end the restart of every Service on every change. Costs: a breaking change while only the dev cluster's `projectmatch-test` uses Secrets, more flags per deploy (Open question 35), and Databases still reach every container (Open question 36) |
| 171 | The dashboard shows one Account at a time. The header names it after the brand: plain text for a Member of one Account, a choice for a Member of several, remembered in the browser's storage (`openupstream.account`); a Project's page shows its own Account. The menu has "Projects" (`/`, also behind the brand) and "Account" (`/account`: the caller's role, Holds, Members and Account tokens; an owner changes roles, removes Members and deletes tokens there, while what prints a secret or names a Database stays with `oup member` and `oup token`), marks the current page, sets the operator's pages apart under "Admin", and puts API keys and sign-out behind the user's e-mail address | every Account stacked on the home page under its name, as before; the chosen Account in the address (`?account=<id>`) or kept per Member by the API; a separate dashboard page behind the brand; creating and rolling tokens on the page | most Members have one Account, so its name is context, not a heading, and the Projects list is the home page: a separate dashboard would have nothing more to show until usage and cost exist. The choice is a preference of one browser, like a remembered tab; the address would have to be carried by every link of a static site. A token's secret is shown once and piped into where it is kept, which a page cannot do (as decisions 128 and 129) |
| 172 | A Project's page shows one section at a time: Overview, Databases, Services, Jobs, Secrets, Keys, Buckets, Domains, chosen in a menu left of it (a row above it on a narrow screen) that counts each kind, and named in the address (`#services`), so a link, a reload and the back button keep it. The Overview lists every Resource in one line with its state. The form for a new Resource opens behind a button, by itself while the Project has none of that kind, and closes once it has created one; a Resource's instances are behind a line that counts them per state, marked when one failed, is restarting or has restarted | one long page with every kind, form and instance table open, as before; the same page with a sticky menu and the forms closed; a page of its own per Resource | the long page hid what exists behind forms and instance tables. A page per Resource is the cleanest with many Resources but a larger change and more clicks for a small Project, which most are for now; it can follow from the Overview's rows. The menu is at the side because eight sections wrap as a row and would sit right under the header's own menu |
| 173 | (Since decision 189 a new Postgres server has its group roles per Database: `oup_connect_<name>`, `oup_read_<name>`, `oup_write_<name>`, built on default privileges, so a grant names its Database: `GRANT oup_write_main TO svc_api`.) Built; of step 3, narrowing ProjectMatch's install is open in its repository (Build order 12) ([ADR-0014](docs/adr/0014-a-container-reaches-the-databases-its-definition-names.md); settles Open question 36): a container reaches the Databases its definition names, with a role of its own. A Service and a Job each have `databases` (`[{name, access}]`, `--database main` or `main:owner`); one that names none gets no `DATABASE_URL`, holds no database password and cannot connect to a Database, since the customers' containers' egress policies let only the pods of definitions that name a Database reach its pods. For `own`, the default, the platform creates one Postgres role per definition and Database (`svc_<name>`, `job_<name>`) that can connect and nothing else; what it may do is the customer's SQL alone, with group roles the platform keeps: one that lets a role connect, and two for the common case (`GRANT oup_write TO svc_api`). `owner` is the account that gives the rights. A Service may name a pre-deploy Job, which the platform runs and waits for before every rollout, so the SQL has run before the new pods ask their first query; when it fails, nothing rolls out. The migration names all of a Project's Databases with `owner` on its existing Services and Jobs. Replaces decision 97's "every Service and Job gets every Database's URL" | levels the platform grants on the deploy (`read`, `write`, `owner`) with a fourth for the customer's own grants; named credentials created ahead of a deploy (Heroku); the customer's own role and connection string in a Secret; roles shared per level; credentials without the network policy; leaving the order of role, SQL and rollout to the customer's script | porting ProjectMatch left the owner's connection string in the container of a browser that reads third-party pages, where AWS gives that host no database access at all; one place where rights are given, so nobody takes three levels for all there is; a role per definition lets Postgres say which Service ran a query and lets one be cut off alone; the platform never manages grants on tables; the pre-deploy Job is what Heroku's release phase, Render's pre-deploy command and Fly's `release_command` are, and also keeps new code off an old schema. Costs: the smallest app names its Database and writes a `GRANT` or says `owner`; the platform cannot check grants; a grant to a role of a Service not deployed yet fails (Open question 35); a deploy can fail halfway by design; a role, a Secret and a pool of server connections per definition and Database; a role lives as long as its Service or Job and is deleted with it, for which every Database has a function that takes away one such role's grants, callable by the one role the control plane connects as, which can do nothing else; the control plane connects into Projects' Databases |
| 174 | CI builds, typechecks and tests in three parallel jobs (`build`, `typecheck`, `test`, one matrix in `ci.yml`); each restores `node_modules` from a cache keyed by the lockfile, which only `main` saves, and runs `npm ci` only on a miss. A pull request that changes nothing but `docs/` and the Markdown files at the root skips the steps, and the jobs still report success | one job running the three in sequence (2m20 per pull request); a path filter on the workflow (a required check would then never report) | a pull request waits about half as long, a docs-only one seconds; `npm ci` runs three times on a lockfile change; a file a build or test reads must never join the skipped paths (`cli/README.md` feeds the website's CLI reference) |
| 175 | `GET /v1/projects` says per Project how many Databases, Services, Jobs and Buckets it holds (`resources`, counted in the same query, deleted ones left out), not for a Project the caller reaches through a grant alone (decision 139). The dashboard's Projects list shows them in each row; no health there yet. A Project is deleted on its own page, at the end of the Overview, no longer from the list | the dashboard asking each Project's four lists, with states too; counts from the API and states from the browser; a summary endpoint of its own | what a Project holds is the control plane's to say, once, for the dashboard, `oup` and the SDK, in one query however many Projects there are. States are read live from Kubernetes per Resource, so a list with health costs a read per Project until states are kept; it waits for that. Delete on every row was the list's most prominent control and the easiest to hit by mistake |
| 176 | The Incus dev cluster is installed and updated from `main` only. `up.sh` marks it with the ConfigMap `deploy-source` in `openupstream-system` (`branch: main`), and on a marked cluster every install step of `infra/dev-cluster` refuses a checkout that is not a commit of `origin/main` or has uncommitted changes, and `platform.sh` images of any other commit; a cluster without the mark takes any commit, as the throwaway ones do. Its k3s token and kubeconfig are kept in the main checkout's `infra/dev-cluster-incus/.state`, which the Incus scripts find from any git worktree | the rule in the docs alone; a check for every cluster; the state in each checkout that ran `up.sh`, or in the home folder | on 2026-11-29 the cluster ran an unmerged branch with a migration `main` did not have, so nothing could be deployed from `main` without breaking it, and four worktrees each held a copy of the kubeconfig while the main checkout held none that worked. A long-lived cluster with apps on it should run what is merged; branches are what the throwaway clusters are for, so the check follows a mark and not the script. One state folder beside the scripts, as the other dev clusters have, but one per machine and not per worktree |
| 177 | Every deploy of a Service is timed step by step for us: a row in `service_deploys` per stored change (written in the same statement, from the request's arrival), closed by a control-plane pass every 3 s once the Service is `running` on it, with the steps read from Kubernetes' own timestamps (the pre-deploy run, the new pods' creation, `PodScheduled`, container start, `Ready`, the kubelet's `Pulled` event; `list events` added to the control plane's ClusterRole) and exported as Prometheus histograms on the metrics port, observed by the replica that ran the pass; a Grafana dashboard "Service deploys". A Service is `deploying` while its Deployment still has an old pod (`status.replicas` above `updatedReplicas`): with `maxUnavailable: 0` the old pod was counted as available and the Service read `running` as soon as its new pod existed; the Platform page's components (decision 164) follow the same rule | the Services operator reporting each step (it polls every 30 s, so it would have to watch pods too); kube-state-metrics' pod timestamps alone; only `oup` printing its wait per state; the histogram computed from the table on every scrape | the steps before the pods (the registry, the pre-deploy Job, the operator's 30 s pass, decision 54) are what kube-state-metrics cannot see and likely the biggest, and a customer's machine reports nothing to us. Kubernetes' timestamps make the steps exact to its second without watching anything, and the row keeps each deploy past Prometheus' 15 days for later analysis. Histograms per replica are the Prometheus convention and cost no database query per scrape. Without the state fix every deploy's end, and `oup service deploy`, came before the new version served |
| 178 | The Services and Jobs operators, and since 2026-11-29 the Databases operator (a Service's or Job's role in a Database, decision 173, waited up to 30 s for its pass, and so did a caller's first role for `oup pg proxy`), are woken by a change of their rows: each holds a long-poll on the internal API (`GET /internal/v1/services`, `/jobs` and `/databases` with `?wait=<tag>`, the tag a hash of the rows' JSON, sent back as `ETag`), which the control plane answers once the rows differ from that tag, or with 304 after 25 s. It looks at them again after each notification on the Postgres channel `operator_rows`, sent by a row trigger on every table the rows are read from (one per transaction, none for a statement that writes no row) (`services`, `jobs`, `projects`, `databases`, `definition_roles`, `key_grants`, `database_roles`), heard on a connection of its own per replica, straight to the primary (the platform's Databases keep CloudNativePG's Secret, whose URI is not the Pooler's), connected again after a failover and counted as a change. The pass every 30 s stays (decision 54) | a shorter interval (every pass applies every object of every Service, so the Kubernetes API's load grows with it); the same long-poll looking at the rows every second; a call from the control plane to the operator | measured (Open question 38): the wait for the next pass was 18 s of a 30 s deploy, more than all the rest. Waking on a change keeps the level-triggered pass and its safety, costs no query while nothing changes, and needs no port or credentials on the operator; comparing the rows' tag makes a write that changes nothing in them wake no pass, and lets one notification cover every table without knowing which rows it touched |
| 179 | The key-encryption key is in no backup. Whoever installs a cluster that is kept saves it outside the cluster by hand: a file encrypted with `age` under a passphrase, in two places that are neither the cluster nor the backup bucket's provider, the passphrase in a password manager, the copy's SHA-256 compared with the cluster's monthly (`docs/runbooks/recover-control-plane.md`, recovery run 2026-11-29 on a single-node dev cluster). Decision 180 adds a task in the dashboard, which asks for it and needs no command | a copy in the backup bucket; relying on the cluster alone; a cloud KMS wrapping it | since Keys (decision 167) the control plane's Database holds what a customer cannot make again, and it is unreadable without this key; a copy next to the backups undoes the envelope (decision 20); a cloud KMS is a second provider (Open question 8) |
| 180 | Built 2026-11-29, run locally and on a single-node dev cluster the same day, where the key copied from the task read the recovered Database (settles Open question 41): the dashboard shows the installation's admins (madAuth's role `admin`, signed in; no API key, no Account token, like the other admin routes) a task "Save the key-encryption key" until one of them confirms it, with the reason next to it: the key is in no backup, and without it a restore reads no Secret and no Key. The task shows the key and its SHA-256 to copy into a password manager (`POST /v1/admin/key-encryption-key/copy`, never cached, every answer logged with the caller; `GET /v1/admin/key-encryption-key` says only whether it is saved); the admin confirms by entering that SHA-256, which the control plane compares with its own key's, and stores who confirmed which key id and when. Once confirmed the key is shown no more, and a new key id (a rotation) opens the task again. The install does not ask | the install stops until the copy is confirmed; both; the task shows a `kubectl` command and the key never passes the API (the assistant's recommendation) | the maintainer chose the task alone, so the install stays quick and unattended, and the download, so an admin needs neither `kubectl` nor `age`. Accepted with it: the control plane gets a route that returns its key-encryption key, so a stolen admin session or a script injected into the dashboard can take it until the task is confirmed, and the key is unsaved between the install and the first admin's visit. The key is shown as text for a password manager, not written to a file (the assistant's choice). The SHA-256 is of the key's base64 text, what `shasum -a 256` gives for the saved value, so the runbook's check and the task agree |
| 181 | A Service with a port gets a startup probe (TCP every second, `failureThreshold` 300: the kubelet restarts a pod that does not listen within 5 minutes) before its readiness probe every 5 s; a worker counts as available after 5 s (`minReadySeconds`, 10 s before) | the readiness probe every second for a pod's whole life (`failureThreshold` 15 to keep its 15 s tolerance); worker waits of 2 s or 10 s | measured (Open question 38): with the operator woken at once, the readiness probe (5 to 6 s, as the first probe came before the server listened) and a worker's 10 s were most of what was left. Probing every second only while a pod starts gives the speed without a probe per second per running pod; a running pod is judged as before. Nearly every start crash (a missing variable, a wrong URL) comes within 5 s, and one later now replaces the old pod and reads degraded until the next deploy. Adding the probe changes every pod template, so each Service rolls once when the operator is updated, starting the new pod first |
| 182 | (Since decision 233 a Service also has a private name inside its Project.) A Service may have a hostname of its own: `public: true` on create or `PATCH` (`oup service deploy --public`, a box on the dashboard) gives it `<service>-<random>.<customer domain>` with one Route `/` to it, kept as a Domain row of the new kind `service` with a cascading foreign key to the Service, verified from the start and hidden from the Project's Domains in the API; `public: false` deletes it, and public again draws a new hostname. Opt-in, only with a port, and no deploy. Services still reach each other only through public hostnames; a private address per Service stays undecided | more generated Domains per Project, routed by hand; every Service with a port public by default (Render's `<service>.onrender.com`); the hostname as a column of the Service that the operator reads; keeping the hostname across private and public | a Project had one generated hostname, so two Services that each need `/` (ProjectMatch's frontend and a separate trendmonitor3 frontend on the Incus dev cluster) needed a custom domain, whose HTTP-01 certificate a cluster unreachable from the internet never gets. Railway's per-service "Generate domain" is the model: set when the Service is made, nothing public unless asked, so a worker's or an internal API's port is not exposed. A Domain row reuses the routing table, the Routes operator, the wildcard certificate and metering unchanged, and the unique index on verified hostnames covers it; hiding it from the Project's Domains keeps a Route to another Service off a hostname that goes with its Service. Costs: a Service's hostname is a random one and changes when it is made private and public again; a custom domain is still the way to a stable name; the Routes operator serves it within its 30 s pass, not at once |
| 183 | The installation's admins see how full the nodes are and who fills them: `GET /v1/admin/capacity` (madAuth's role `admin`, signed in; no API key, no Account token, like the other admin routes), shown on the dashboard's "Sites & nodes" page below the nodes. Per node its CPU and memory: allocatable, requested (what its pods that have not ended request, init containers and gVisor's overhead counted as the scheduler counts them) and used by the whole machine, its system and k3s included (node-exporter, joined to the node by `node_uname_info`), and what is left to request; the totals of the compute nodes and of all nodes; per compute Site the largest new Database by the room check's rules (decisions 110 and 151) on the Ready compute nodes (with a single compute Site, its node's room alone; disk not counted). Then every live customer Project, with or without pods, with its Account's name, then each deleted Project that still has pods, with when it was deleted (`deletedAt`, decision 188; SDK 0.12.0), and below them the platform's own Project and every other namespace with pods (monitoring, Garage, Kubernetes' own), each with its pods' requests and use (CPU from the CPU agent, or from cAdvisor for pods on the quorum-only nodes, where the agent does not run; memory as the pod cgroup's working set, as decision 124); memory used beyond a request is marked, a namespace that requests none is not. Requests from Kubernetes with the reads the control plane's ClusterRole already has (`list` on nodes and on pods cluster-wide), use from Prometheus; without it the figures used are null and the requests are still shown. SDK 0.11.0 adds `getCapacity` | a separate Grafana dashboard (history, but a port-forward and Project ids instead of names); both; only customer Projects in the table; a node's use as the sum of its pods; the Kubernetes metrics API (`kubectl top`) | the admins asked where the cluster's CPU and RAM go; one page in the dashboard needs neither `kubectl` nor Grafana, and Prometheus is the source the Projects' usage and the bill already use (decision 124). The platform's rows make the table add up to the nodes and show where the reserve goes (on the Incus dev cluster on 2026-11-29 monitoring requested 2.5 GB and used 5.1 GB, which the scheduler does not see); the whole machine's use shows how full a node really is, so it is more than its pods' sum, which the page says. Costs: the admins see every Account's and Project's name, which no admin route showed before; one more admin endpoint and five Prometheus queries per page load (every 30 s while it is in front) |
| 184 | `main` takes pull requests only through GitHub's merge queue: a branch ruleset without bypass requires the queue (squash) and the CI workflow's four jobs, which run on `merge_group` for a pull request merged on top of `main` and of the ones queued before it. The Images workflow skips the queue's branches | CI on each pull request alone, as before; "require branches to be up to date", which makes every merge force the other open pull requests to update and run CI again; turning off node-pg-migrate's order check | two pull requests that each pass alone can break `main` together: on 2026-11-29 three merged within an hour with migrations at one timestamp, and the control plane did not start on the Incus cluster (PRs 162 and 163). A test for it existed after the first and did not stop the second, since each pull request's CI saw `main` as of its last push. Costs: one more CI run before each merge, and a test that fails at random removes a pull request from the queue |
| 185 | Monitoring's memory requests are about what each container used at its peak (a day's maximum of its working set on the Incus dev cluster, 2026-11-29), and each container has a request (Alloy's config-reloader keeps the chart's 50 MiB): Prometheus 1280 MiB, limit 2.5 GiB (before 768 MiB and 1.5 GiB, with a peak of 1.49 GB at 285,000 series; 1536 MiB until decision 187's series cut brought its peak to 1.17 GB at 140,000, measured over the hour after its head turned over); Grafana 832 MiB and its two sidecars 112 MiB each; Alloy 384 MiB per node; Loki 320 MiB and its rules sidecar 112 MiB (its limit stays 1 GiB for the etcd on the non-compute Site's node); kube-state-metrics and the Prometheus operator 96 MiB, node-exporter 48 MiB, the config-reloaders 32 MiB; Alertmanager unchanged. Limits are twice the request | requests from the chart defaults (none for most); limits only; a VerticalPodAutoscaler | the capacity page (decision 183) showed monitoring requesting 2.5 GB and using 5.1 GB: the scheduler placed customers' pods into memory monitoring already held, and Prometheus was 50 MB from its OOM kill. A request at the measured peak makes the free room on the page and in the room check true; a VPA is one more component for one namespace. Costs: about 4 GB less to request on the Incus dev cluster's compute nodes (about 3.8 GB of monitoring requests on a single node), and the figures need measuring again as the series grow; CI has no Helm, so `infra/monitoring/values.test.mjs` checks the values files themselves, not the rendered pods |
| 186 | A Service or Job waits until its role is there in the Database: a role is ready once the control plane's pass (every second) has asked the Database, Postgres itself as `oup_admin` (`pg_roles`, with a login), or the Cluster's status for a Database from before `oup_admin`. Until then the definition is `held`: the Services and Jobs operators leave its objects, a Job starts no run, and a pre-deploy run does not start. A Job's row leaves such a Database out, so no operator renders the owner's URL for it | each app waiting for its role itself, as the worker demo's `migrate` does; trusting CloudNativePG's status alone, which keeps a dropped role listed and shows a role with owner-granted memberships as never reconciled; a fixed delay | the control plane stores a role before CloudNativePG has created it (1 to 2 s since decision 178 wakes the Databases operator, longer when the Database is busy or down), and in that time a pod could not log in and a pre-deploy run could not grant the role anything. Costs: the control plane runs a second kind of statement in a customer's Database, a read of `pg_roles` as `oup_admin`; a pass every second, one query when nothing waits; a definition whose Database is down stays held |
| 187 | Prometheus drops at scrape what it holds twice or what nothing reads, in `kube-prometheus-stack-values.yaml`: from the kubelet job every `apiserver_`, `etcd_`, `scheduler_`, `workqueue_`, `aggregator_`, `authentication_` and `authorization_` metric (on k3s the kubelet's `/metrics` is the whole server process's registry, so these come again from each server node, about 120,000 series that the apiserver job has), and from the apiserver job the `_bucket` series of 13 latency and size histograms that no alert rule or dashboard reads (etcd request duration, request and response sizes, watches, admission, flow control, scheduler plugins and events; about 51,000), keeping their `_sum` and `_count`. Both lists start with the chart's own rule, which a list of ours replaces. On the Incus dev cluster on 2026-11-29 this is about 171,000 of 339,000 series. `infra/monitoring/values.test.mjs` checks that the series kube-prometheus-stack's rules and dashboards read are kept | dropping only the duplicates (35%, nothing lost); scraping k3s's components on their own endpoints instead of the kubelet's; a shorter retention or a larger scrape interval | Prometheus's memory follows its series (1.49 GB at 285,000) and the compute nodes had about 1.3 GB left to request after decision 185. The duplicates carry no information; the histograms' percentiles were never asked for, and rates and averages stay. Retention and interval would cut history and resolution of everything, the customers' usage and metering included. Costs: no percentiles of those histograms when debugging the API server; the drop lists need comparing with the chart's defaults when it is upgraded; once the head had turned over, Prometheus's head held about 140,000 series instead of 350,000 and its working set peaked at 1.17 GB instead of 1.49 GB, so its memory request (decision 185) went from 1536 to 1280 MiB |
| 188 | The cleanup removes a deleted Project's namespace a few minutes after the delete: once the deletion is older than the operators' grace (5 minutes) and its Databases' objects are removed, it deletes the namespace and records `projects.namespace_removed_at`. The Project's and its Databases' rows and the backups stay until the retention is over, as before, and the row goes once it has no Database or Bucket rows left. The admins' capacity page lists a deleted Project while it still has pods, with its name, Account and `deletedAt`. Changes the order of decisions 48 and 58 (cleanup step 4), which removed the namespace only with the row | removing only the database tunnel's six objects (Deployment, Service, NetworkPolicy, two Middlewares, IngressRoute), which needs delete on five more kinds in the control plane's ClusterRole and a marker of its own, and keeps the empty namespaces; leaving it | until now the namespace waited for the backups' retention (7 days), and with it everything in it kept running: on the Incus dev cluster on 2026-11-29 two deleted Projects' database tunnels held 20m and 128 MiB each, and a deleted Project's Services and Jobs would have run on too, since only their operators' passes stop. Nothing in the namespace is needed for that wait: a restore can only target a live Project, the backups are in the bucket, and a missing ObjectStore counts as removed when the backups are purged. The operators read only live Projects' rows, so nothing applies the namespace again. No new right: the control plane's ClusterRole already deletes namespaces. Open question 7 stays open; an undo would have the operators apply the Project again from its rows and bring its Databases back by restore. Costs: one column and one more cleanup step |
| 189 | Built but for ProjectMatch (Build order 13 steps 1 to 3) ([ADR-0015](docs/adr/0015-several-databases-per-postgres-server.md)): a Database is one Postgres database in a Postgres server, which holds one or more Databases of its Project and is what runs, is sized, fails over, is backed up, restored and billed. A server is created with its first Database (`oup pg create main --memory --storage` as today) and deleted with its last; `--server main` adds a Database to one. Everything that names a Database keeps naming it (grants, `databases`, URLs, `oup pg proxy`). Inside a server each Database's database, owner and group roles are named after it (`oup_owner_<name>`, `oup_connect_<name>`, `oup_read_<name>`, `oup_write_<name>`), the read and write groups built on default privileges, not on `pg_read_all_data`; a Service's role stays one per server, with `CONNECT` only on the Databases its definition names. Each Database has its own Poolers, admitting only its database, and the egress policies select them; the instances are shared. A restore restores a server into a new one with all its Databases, named `<name>-<new server>`; nothing restores one Database. Existing Databases each become a server of their own under the same id, keep their layout and take no second Database | one Database with a schema per service (works today, but `oup_read`/`oup_write` and Members' `read`/`write` roles reach every schema); keeping a server per Database; a Database that keeps its sizes and holds a list of inner databases (every reference gains a second key); empty servers that outlive their last Database; creating the server first, always; group roles shared by all Databases of a server (a grant in one Database would reach the others); one Pooler per server; restoring one Database by restoring the server and dropping the others | ProjectMatch's sign-in tables need to be apart from its own, and a server of their own costs a second 256 MB floor on two instances, two PgBouncers and a storage minimum for a few MB. Postgres holds several databases in one server and gives `CONNECT` per database, but its roles and memberships are server-wide, so every right is tied to a Database by name. RDS, DigitalOcean, Aiven, Neon and Azure have the same server and databases shape and restore whole servers; CloudNativePG has a `Database` resource. Costs: Databases on one server share memory, CPU, connections, restarts, failover and every restore; a grant names its Database; the read and write groups cover only what the owner creates; one Database cannot be restored alone; a superuser-owned function in `template1` (`oup.setup()`, callable by `oup_admin` only) does the part of a Database's setup in a running server that CloudNativePG's `Database` resource and managed roles cannot (settles Open question 44; tried on CloudNativePG 1.31.0-rc1); two server layouts until the old ones are gone |
| 190 | A dev cluster may run less monitoring, set for `infra/dev-cluster/monitoring.sh` and recorded in the ConfigMap `monitoring/monitoring-settings`, which later runs keep until set again: `PROMETHEUS_REPLICAS=1` (one Prometheus instead of one per compute Site; the stopped one's volume is deleted), `PLATFORM_LOGS=off` (no Loki and Alloy; their releases and Loki's volumes are deleted, its Garage bucket and key stay), `GRAFANA=off` (no Grafana and none of its dashboards). Defaults run everything, as decision 106 has it; production keeps that. The Incus dev cluster runs all three (2026-11-29) | switching monitoring off (metering, storage auto-grow, the Projects' usage and the capacity page read Prometheus); smaller requests than measured (decision 185); bigger VMs; settings passed on every run without a record | on the Incus dev cluster monitoring requested 7.1 GB of 19.3 GB on the compute nodes after decision 185, and a customer Job of 3 GB stayed Pending with 1.3 GB left per node. Prometheus is needed, its second copy, the platform's log history and Grafana are not on a dev cluster: together about 4.2 GB. Recorded, so the next `monitoring.sh` from the Update steps does not bring them back unasked. Costs: with one Prometheus, metering, storage growth and the usage get no data while its Site is down; no platform logs are kept and no dashboards shown there; `monitoring.sh` deletes volumes when one is turned off |
| 191 | Each background loop of the control plane holds its advisory lock on a connection of its own (a `pg.Pool` with `max: 1` per loop, `control-plane/src/exclusive.ts`), never on one of the pool its pass and the API share; that pool waits at most 10 s for a free connection (`connectionTimeoutMillis`), then the request or pass fails and is logged | a bigger shared pool; one lock connection per replica for all loops; one Kubernetes Lease electing a leader that runs every loop | on the Incus dev cluster (2026-11-29) the dashboard showed "Loading…": #184 brought the loops to 10, as many as `pg.Pool`'s default `max`, and one replica held every lock, each on a pool connection, while each pass waited for another, forever (`pg` waits without a limit by default); every request on that replica hung. A lock connection outside the pool cannot starve it, however many loops are added, and the loops stay independent: a lost connection drops one loop's lock, and both replicas still share the loops. A bigger pool only moves the limit (HikariCP's pool sizing: a pool needs tasks × (connections each holds − 1) + 1); a shared lock connection needs reconnect logic for all loops at once; a Lease is a new mechanism with a Role, a failover of its duration and an idle second replica. Costs: up to one Postgres connection per loop and replica (20 for 10 loops of 100) |
| 192 | (Since decision 198 the burst is a choice of 1, 2 or 4 times the CPU, 2 by default, each billed as a unit of its own.) A Service's or Job's pod requests its configured CPU and may burst to twice it (`CPU_BURST_FACTOR`: the CPU limit is 2 × the request); memory keeps request equal to limit ([ADR-0016](docs/adr/0016-services-burst-cpu-and-overcommit-memory.md)). It is guaranteed its CPU when the node is busy and uses idle cores up to the limit, free of charge (decision 195); API, `oup`, dashboard form and room checks are unchanged | request = limit (decision 93); no CPU limit, as Databases (first version of this decision, revised the same day before it merged); a request of 250m per GiB of memory without the `cpu` field, as Databases; half the configured CPU as the request; burst credits as Azure's B-series, AWS's T instances and Fly.io's shared CPUs have them; a CPU pool per Project (a ResourceQuota) | a Service never used an idle core. Under contention a cap and no limit give the same share (the weight comes from the request); with idle cores the cap keeps what a customer sees between 1× and 2× of what they tried, bounds how far a runaway loop or a crypto miner reaches on a node, limits cache and memory-bandwidth interference with neighbours, and gVisor shows the container 2× its CPU (rounded up) as its core count, so thread pools size to it. Credits protect a flat-priced instance's provider; with bursts free they add nothing. Costs: a burst beyond 2× is throttled by the CFS quota (tail latency for bursts of threads); Services and Jobs move to Burstable QoS (as Databases are), where the kernel's OOM killer picks small ones first in a node-wide OOM; pods without a CPU request (Traefik, the Poolers) competed with every busy Service at the lowest weight (decision 194); gVisor's sandbox held 22–23 MiB with 2 or 4 CPUs shown, within its 64 MiB overhead (4-vCPU dev nodes; the 16-thread servers not checked); rolling it out restarts every Service once; an idle Service still holds its CPU in the scheduler's count |
| 193 | Built (Build order 14 steps 2 to 4, [ADR-0016](docs/adr/0016-services-burst-cpu-and-overcommit-memory.md); what happens to a node out of memory and swap, and a raise that does not fit in place, changed by decision 204): a Service's memory limit stays its configured memory and is billed (metering reads limits); its request follows measured use, set by a control-plane pass every 5 minutes to the peak × 2 after 1 hour of history, × 1.5 after a day and × 1.25 of the last 7 days after a week (at least 64 MiB, at most the limit, raised at the next pass when use exceeds it), applied to running pods in place and to the pod template only on a deploy. Jobs keep request equal to limit. Compute nodes get encrypted swap of a quarter of their memory (`infra/swap/setup.sh`: on a server one partition per NVMe disk outside the RAID, at the same priority; on a dev cluster's VM a swap file; dm-crypt with a random key per boot) with the kubelet set to `NoSwap` (it tolerates swap and gives no container any: LimitedSwap made it refuse in-place resizes, seen on the Incus dev cluster); the swap agent, a second container of the CPU agent's pod running as root, sets gVisor pods' swap limits on their pod cgroups (limit less request, not the kubelet's share of the swap by request, which would give the idlest Services the least); and `NodeMemoryAbove80Percent` fires above 80% used memory for 10 minutes; nothing moves pods by itself | a fixed request of half the limit; customers setting request and limit; billing the request or measured memory (as Railway); the Descheduler moving pods at 80% used, or a control-plane pass doing so; swap without per-pod limits; no swap; swap of the node's memory size or a fixed 8 GB; a swap file on the mirrored system part or a logical volume in the Databases' volume group; the CPU agent itself writing the limits as root | Services use half or less of their configured memory, and a node is full by requests long before it is by use. Measured requests let the scheduler place by real use; swap turns a full node slow instead of killing pods (tested under gVisor, Open question 23's measurements in the ADR). Each Site has one compute node, so a move goes to the other Site, away from the Service's Database. Costs: a node can run out of memory in fact while it has room by requests, and during a Site outage swap may thrash; a request can be too low for up to a week; swap holds customer data, hence dm-crypt with a key per boot; unmirrored swap partitions are the fastest and need no space from the system part or the volume group, but a dead disk takes the pages on it, and the processes they belong to crash; the swap agent runs as root with a writable cgroup mount (no capabilities, a read-only root filesystem), the CPU agent beside it stays an unprivileged reader; the servers' partitioning is done by hand at the operating system's install (`docs/self-hosting.md`); only gVisor pods swap, runc pods (Databases, most of the platform) never; the gain is ours (customers pay for configured memory) |
| 194 | Traefik requests 100m CPU per pod (`infra/ingress/traefik-values.yaml`) and every PgBouncer of a Database's Poolers 25m (`POOLER_CPU_MILLICORES`, the `pgbouncer` container in the Pooler's pod template); no memory requests and no limits | `kube-reserved` and `system-reserved` on the compute nodes; a CPU limit for Services at a multiple of their configured CPU; leaving them BestEffort | both requested no CPU and so had the lowest CPU weight on their node; once Services burst into idle cores (decision 192) one CPU-heavy Service could slow every Project's ingress and every Database's connections on its node. A request gives them a share in proportion when the node is busy and costs nothing when it is idle. k3s and containerd run in `system.slice`, outside the pods' cgroup, and keep about a seventh of a busy 16-thread node by its default weight, so reserving for them is not needed for this. Costs: the values are estimates, not measured; the room checks and the scheduler count 100m per compute node and 100m per Database (four PgBouncers; 25m on a single node), which the Database room check (decision 151) does not add to its own figure; every Pooler restarts its pods once on rollout, a reconnect for each Database's clients |
| 195 | (Since decision 198 `cpu_hours` is three units, one per CPU burst: `cpu_hours_1x`, `_2x`, `_4x`. Since decision 200 a Postgres server's memory, which carries its CPU, is a unit of its own.) CPU is billed as configured, not as used: Services and Jobs by `cpu_hours`, their pods' CPU request × the time they run (read like their memory: running Service pods minute by minute, Job runs to the second); a Database's CPU, which follows its memory (decision 151), and its PgBouncers' are in the price of its memory, with no CPU event. Bursts up to the limit (2×, decision 192) are free. `cpu_seconds` events from before stay; the CPU agent's counts serve the usage and capacity figures. The goal "pay for what you consume" becomes "pay for what you configure" ([ADR-0016](docs/adr/0016-services-burst-cpu-and-overcommit-memory.md)) | CPU-seconds as measured (decision 114 and 115, until now); configured CPU plus measured CPU above it, as AWS's T instances in unlimited mode; requested CPU billed with no limit | a requested core cannot be scheduled for anyone else, whether used or not: under measured billing an idle 2-CPU Service blocked two cores and paid for almost none (Open question 23), and busy customers paid for it through the price per CPU-second. Billing the reservation makes the bill computable before a deploy, follows one rule for CPU and memory, gives customers a reason to right-size, and is what Fargate, Fly.io and GKE Autopilot do (Railway bills use). Without a cap free bursts would be unlimited, hence decision 192's 2×. Costs: an idle Service pays for its CPU around the clock (a 250m hobby Service pays 0.25 core-hours per hour), so the unit price must allow for that; CPU billing still reads Prometheus (kube-state-metrics), as memory and egress do; customers who configured much CPU and use little pay more than before; the billing service needs a price for `cpu_hours` and none for `cpu_seconds` any more |
| 196 | The dashboard's Databases section shows one card per Postgres server (decision 189), also for a server with one Database: the server's sizes, Home site, resize (`PATCH …/postgres-servers/{id}`) and usage once, then each of its Databases as a row with its state, connection and delete; a delete of a server's last Database says that the server goes with it. The server's name is the API's (`GET …/postgres-servers`), also in the form that adds a Database to a server; the Overview lists a shared server's Databases by its name instead of its sizes | a card per Database, each saying which others share its server (as before); grouping only the servers that hold two or more Databases | the sizes, usage and resize are the server's, so on a card per Database they showed twice and a resize of one Database seemed to touch it alone; one layout for every server reads the same whatever a Project holds, as DigitalOcean (cluster), Aiven (service) and RDS (instance) list databases under the server. A server keeps its name when the Database it was named after is deleted, which the Databases alone cannot tell. Cost: a Project with one Database per server sees one more level in every card, and the page asks one more list |
| 197 | A Pooler's Deployment rolls one pod at a time (`deploymentStrategy` RollingUpdate with `maxSurge: 0`, `maxUnavailable: 1`), for the read Pooler too | Kubernetes' default (25% surge, the new pod first); preferred instead of required anti-affinity between a Pooler's pods; a third compute Site to surge into | with one PgBouncer per Site required (decision 43), a new pod started first had no Site to go to, and every change of the Pooler's pod template hung with the new pods Pending and the old ones serving: seen on the Incus dev cluster on 2026-11-29 when decision 194 gave the PgBouncers a CPU request. Preferred anti-affinity would let both PgBouncers land in one Site and a Site failure take the connection path with it. Costs: during a rollout a Database has one PgBouncer for a moment; clients connected to the replaced one reconnect, as when a node drains; a single node's one PgBouncer is gone for the seconds its replacement takes to start (before, its rollout hung too) |
| 198 | Each Service and Job has a CPU burst, `cpuBurst` 1, 2 (the default) or 4: its pods' CPU limit is that many times the configured CPU, the request stays the configured CPU ([ADR-0016](docs/adr/0016-services-burst-cpu-and-overcommit-memory.md)). In the API, the SDK (0.13.0), `oup` (`--cpu-burst`) and the dashboard's forms; a change rolls the pods; the room checks are unchanged. Each choice is billed as a unit of its own, `cpu_hours_1x`, `cpu_hours_2x` and `cpu_hours_4x`: the quantity is the pod's CPU request × the time it runs, as before (what it uses, bursts included, is not counted), and the unit is the burst it was set to, read from its CPU limit over its request (unknown: 2×); the `cpu_hours` events from before stay (usage events are append-only), all of pods that burst 2×. Unit prices per configured core-hour, net, for the billing service: €0.010 (1×), €0.012 (2×), €0.020 (4×). Revises decision 192's fixed 2× | one burst for every Service (decision 192, 2×); 4× for every Service at €0.02; 2× with a lower price alone; one unit `cpu_hours` with the burst as a column of usage events; 2× at €0.025 | providers that bill measured use (Railway about €0.024 per used core-hour, Scaleway €0.036) sell an idle core several times over. Billing the reservation with 2× bursts matches Railway at 20% average use only near €0.010, which is about our cost (€0.008 to €0.012 per reserved core-hour on the planned servers with half of each kept for the other Site); a higher burst is the overcommit lever, so a typical web Service at 4× and €0.02 pays what it would on Railway, while 1× gives the same speed on an idle and a busy node and the cheapest bill for a Service that runs at its peak. Fly.io likewise sells shared and performance CPUs as products of their own. A unit per choice keeps one price per unit (decision 74) and needs no change to the usage events or the internal API's sums. Costs: 2× is priced about at cost, so the margin must come from 4×, Postgres and storage; a 4× Service reaches four times its share on an idle node (a runaway loop, cache and memory-bandwidth interference for its neighbours), and gVisor shows it four times its CPU as its core count; bursts are best effort, and when every pod bursts each gets its request; a fourth choice needs a new unit and an SDK release; the prices live in the private billing service, not in this repository's code |
| 199 | Alerts have one of two owners ([ADR-0017](docs/adr/0017-platform-alerts-and-customer-alerts.md), Build order 15, built). A platform alert is ours to fix (nodes, Sites, the platform's components, a customer Database's availability, e.g. `NodeMemoryAbove80Percent`) and is mailed as before: the rules in `rules.yaml` carry `owner: platform`, the stack's defaults count as platform alerts. A customer alert is one only the customer can fix (more memory or storage, a higher maximum, a settled Hold, their code): rules in `infra/monitoring/customer-rules.yaml` with `owner: customer`, customer Project namespaces only, sent by Alertmanager to the `"null"` receiver; each names its Resource (`resource_kind` as a rule label, `resource_id` from the pod's name by `label_replace`). The control plane serves the firing ones per Project (`GET /v1/projects/{id}/alerts`, from Prometheus's alerts API, which has the rendered `summary` and `fix` and `activeAt`; SDK `listAlerts` 0.14.0, `oup alerts` 0.8.0), and the dashboard's Project page shows them in an "Alerts" section after "Overview" (its count red in the menu, a notice on the Overview and a mark on each Resource's row while one fires; read with the page every 10 s). Built: `ServiceOutOfMemory` (a running replica whose last stop was `OOMKilled`; since decision 203 until the Service changes, before it an hour), `ServiceMemoryNearLimit` (the pod's working set above 90% of the pod's limit for 15 minutes, both on the pod's cgroup), `ServiceRestarting` (more than 3 restarts in 15 minutes, unless the last stop was `OOMKilled`), `JobRunOutOfMemory` (since decision 203 the Job's newest kept run, before it any run while its pod was kept, 24 hours), `PostgresServerStorageAtMaximum` (the fullest volume above 90% for 10 minutes and not growing: at the server's `maxStorageGb`, auto-grow off or a Hold, from the control plane's `openupstream_postgres_server_storage_growth_blocked{namespace, cluster, reason}`, read from the rows on every scrape so both replicas answer the same; `DatabaseVolumeFull` leaves those volumes out, except the platform Project's; one per server, decision 189). `ServiceDiskNearLimit` and `JobRunDiskNearLimit` (a pod above 80% of the 2 GiB of decision 121 for 10 or 2 minutes, from `openupstream_pod_ephemeral_storage_used_bytes`, which the CPU agent reads from its node's kubelet stats summary with `get` on `nodes/stats`, against kube-state-metrics' limit). A symptom with both owners is two rules, one per cause. Nothing is mailed to customers. Narrows the scope line "Logs and alerting as a product" | everything to the platform (until now: our mail got alerts we could not act on, the customer learned nothing); the control plane evaluating thresholds itself per request (re-implements `for:` and the rules in TypeScript); the `ALERTS` series instead of the alerts API (no annotations); the control plane mapping pods to Resources through the pods it lists (an alert of a pod that is gone would name nothing); also mailing the Account's owners (Heroku's threshold alerting); alert policies the customer defines (DigitalOcean App Platform); an Alertmanager webhook into the control plane that keeps a history | since decision 193 a Service's limit is the memory the customer configured and pays for, so a stop at that limit is theirs to fix, while a node running out is ours; AWS's Health Dashboard splits service health from "your account health" the same way. Prometheus rules reuse the PromQL, `for:` and labels of `rules.yaml` with no new state, and the control plane already queries Prometheus for usage. Measured on the Incus dev cluster (2026-11-30) with throwaway gVisor pods: a gVisor pod's memory is on its pod cgroup only (the container's series read 0), a stop at the container's limit is reported `OOMKilled` (exit code 128) with no OOM kill on the host's cgroup, root filesystem writes are evicted at the `ephemeral-storage` limit but `/tmp` is a tmpfs in the sandbox that counts as memory, and Prometheus has no disk metric for gVisor pods. Costs: two rule files and an owner to choose for every new rule; alerts exist only while they fire, with no history; a customer who does not open the Project misses them; none without Prometheus, or while a dev cluster's only Prometheus (decision 190) is in a dark Site; the route reads all active alerts of the installation per call and filters them; the CPU agent needs `get` on `nodes/stats` for the disk rule |
| 200 | Built ([ADR-0018](docs/adr/0018-postgres-tiers-and-storage-prices.md); settles Open question 46): a Postgres server's memory and storage are billed in units of their own, `postgres_memory_gb_hours` and `postgres_storage_gb_hours`, net €0.030 per GB-hour and €0.20 per GB-month (€0.000274 per GB-hour), the standby, its CPU (decision 151) and the backups included; Services' and Jobs' memory stays `memory_gb_hours`, Buckets' bytes `storage_gb_hours`; the server's events from before stay in those. Backups are always on: WAL archived continuously, a base backup every week (Sunday 03:00 UTC, the first at creation) and 14 days of point-in-time restore, where it was a daily base backup and 7 days. SDK 0.15.0 | one memory price for every Resource, high enough for Postgres (Services' memory the dearest on the market); a price per unit and Resource kind in the billing service (revises decision 74, the unit alone no longer gives the price); €0.025 or €0.040 per GB-hour; €0.15 or €0.25 per GB-month; daily base backups; 30 days of retention; backups a customer may turn off | at cost a server's memory is ≈ €0.008 per GB-hour (two instances' memory and CPU) and its storage ≈ €0.045 per GB-month (two RAID 1 copies, backups), so a shared price would have sold Postgres at a loss or Services dear. With a standby, 1 GB and 10 GB cost €23.90 a month, against $30.30 at DigitalOcean and $40.80 at Fly.io; storage is below DigitalOcean's $0.21, Fly's $0.28, Render's $0.30 per instance and Neon's $0.35 plus history. Barman Cloud takes full base backups only, so daily ones over weeks of retention would cost ≈ €0.12 per GB-month of database; weekly with 14 days is ≈ 2.5× the database, ≈ €0.02. The standby replays a mistake at once, and restores (decisions 108, 189) and undoing a delete (decision 60) need backups, which no major provider sells Postgres without. Costs: a restore may replay up to a week of WAL; a write-heavy database's backups may outgrow its storage price (then a measured backup unit, as Neon's history); four new units, each needing a price in the private billing service |
| 201 | Built ([ADR-0018](docs/adr/0018-postgres-tiers-and-storage-prices.md)): a Postgres server has a `tier`, `production` (the default, as before) or `development`: one instance in its Home site, one PgBouncer preferring that Site, no WAL archiving and no ScheduledBackup, billed as `postgres_dev_memory_gb_hours` and `postgres_dev_storage_gb_hours`, net €0.010 per GB-hour and €0.03 per GB-month (2.5× our cost). Set at creation (`tier` on a new Database or a server restore, which takes its source's unless told; `oup pg create --tier`; the dashboard's form), changed with PATCH both ways (`oup pg resize --tier`, the server card): to production needs room for a standby outside the Home site and counts as a grow, which a held Account may not; to development removes the standby, the read Pooler and the ScheduledBackup (the operator deletes them, `delete` on those kinds) and keeps the ObjectStore and the backups taken. A development server can be a restore of a production server's backups. Platform Databases stay production | development servers for the same price; daily backups with 3 days for development; only upgrades; €0.012 per GB-hour and €0.05 per GB-month; a standby and backups as two separate switches (four combinations, eight units) | tests, e2e and staging need neither a standby nor backups, and production prices would send those databases elsewhere; Render's Basic, Heroku's Essential and Standard and Aiven's Hobbyist sell the same. One switch with two names says what each is for. 1 GB and 10 GB cost €7.60 a month, against $22 at Render and $22.85 at Neon. Costs: a development server is down while its Home site is, and its data goes with its server or volume, with no restore or undo of a delete unless it was production before; a tier change rolls the instances; a server that turned development keeps its old backups, without retention, until it is deleted and its window has passed |
| 202 | [ADR-0018](docs/adr/0018-postgres-tiers-and-storage-prices.md): Buckets stay on Garage, three copies on the compute servers' NVMe while those have room; Bucket storage is priced at net €0.020 per GB-month (`storage_gb_hours`). Garage moves to HDD storage servers, one per Site (data on HDD, metadata on SSD), once Buckets hold 2 TB or Garage uses more than half of the free volume group of any Site's compute server, whichever comes first. Hetzner Object Storage stays the backup target only (decision 27) | reselling Hetzner Object Storage (≈ €0.0087 per GB-month); HDD storage servers now; a price at today's cost (≈ €0.036 per GB-month once disk must be bought) | Hetzner Object Storage allows 100 buckets and 200 credentials per account, made only by hand in its console, in one location: it would need an S3 gateway of our own and make every Bucket depend on one Site, against decisions 5 and 25. Three HDD servers (e.g. Hetzner SX65, 4 × 22 TB, ≈ €104 a month) store three copies for ≈ €0.004 per GB-month but cost ≈ €300 a month before any Bucket, worth it only beyond ≈ 35 TB; until then the compute servers' disks, sized for memory, are mostly empty. Costs: below cost once the NVMe has to grow, which the trigger is to forestall; HDD servers at OVH in Limburg and at netcup are not checked yet |
| 203 | What happened to a Service or a Job is kept ([ADR-0019](docs/adr/0019-resource-events.md), Build order 17, built). `ServiceOutOfMemory` fires while a running replica's last stop was `OOMKilled`, with no time window: a deploy or a memory change replaces the pods and ends it. `JobRunOutOfMemory` fires while the Job's newest kept run was stopped for its memory. A control-plane pass every 30 s on one replica (lock 7_310_012) lists the pods of every Project's Resources and records each new stop of a Service's or a run's container and each eviction in `resource_events` (`out_of_memory`, `crashed`, `exited` for a Service, `evicted`), unique by pod, container and time, kept 30 days, a deleted Resource's too; pods being deleted and runs that succeeded are left out. `GET /v1/projects/{id}/events` (`limit` up to 500, `resource`), SDK 0.16.0 `listEvents`, `oup events` (CLI 0.10.0), and the dashboard's Alerts section lists the newest 50. Changes decision 199 ("nothing kept once an alert clears", the hour's window) | keeping the hour's window (an out-of-memory stop needs a fix and should not vanish); only the alert lasting until a change, no events (no record after the deploy that fixes it); Kubernetes' own Events (kept an hour, and a container's stop is no Event); recording through Prometheus (the ALERTS history is dropped after 15 days and has no exit codes or messages); a watch on pods instead of a list every 30 s (more code for a stop that waits 30 s) | a stop for memory usually needs a code fix, so its alert should stay until the customer acts, and what happened should be readable after the fix; Render's Events page, Fly.io's Machine events and Heroku's R14 in its metrics keep the same. A list every 30 s needs no new right (the control plane lists all pods for the capacity page). Costs: one table and one pass; a crash-looping container that stops more than once between two passes counts once per pass (Kubernetes keeps only the last stop); a stop on a pod deleted within 30 s is missed; an eviction is dated by the pod's Ready condition; a single old out-of-memory stop keeps its alert until the next deploy, and a pod replaced for another reason ends it without a fix |
| 204 | Built and tried on the Incus dev cluster (2026-12-01) ([ADR-0020](docs/adr/0020-node-memory-under-pressure.md)), after a node of the Incus dev cluster froze in the memory-pressure test (2026-11-30). Changes parts of decision 193. The kubelet evicts at `memory.available<100Mi` again (k3s's disk-only `evictionHard` had dropped every default, so it never evicted for memory), with k3s's disk thresholds restated; `vm.min_free_kbytes` 1% of memory (at least 128 MiB) and `vm.watermark_scale_factor` 200 so kswapd swaps earlier; k3s never swaps (`MemorySwapMax=0`). The swap agent checks every 2 s and stops the gVisor pod holding the most swap (`cgroup.kill`, one per 20 s) once swap is 90% used with at most 10% of memory available, or memory pressure (`full avg10`) reaches 20%. The sizing pass writes a raise the kubelet deferred or found infeasible into the pod template at the next pass of either replica (within 5 minutes; 5 seconds in the test), which rolls the Service onto nodes with room. Tried: overcommitted Services past memory and swap were stopped one every 20 s (14 in 4 minutes 20 seconds) until the next pass raised them, one rolling to the other node; the node answered throughout, and Database lookups averaged 221 ms against 59 ms before. Pods that cannot swap, pinned past the scheduler, held the node at its watermarks, slow (lookups 6.6 times slower), and nothing stopped them: the kubelet's `memory.available` read 1 GiB above `MemAvailable` and never reached 100 MiB | systemd-oomd (`ManagedOOMSwap`); a higher or soft eviction threshold; evicting through the API; capping the swap limits' total to the node's swap; no overcommit | the test: a node at 84% used with full swap carried on (Database lookups three times slower for a minute, then fine, Databases never swapped); past memory and swap the kernel's OOM killer stopped one sandbox, then reclaim blocked every process for minutes and the node never recovered. Its etcd member went with it, and with the second VM stalled on the same host disk the whole cluster's API was down. The kubelet does not count swap, so only something that reads swap and pressure acts in time, and a local kill needs no API server. Three deferred raises left pods using 900 MiB on 76 MiB granted, which nothing moved; VPA's `InPlaceOrRecreate` recreates such a pod. Costs: the stopped Service's container is restarted on the same node and recorded as `crashed`, not as the node's memory; a Service may roll by itself; 1% of memory stays free; the thresholds are estimates from two tests on one 10 GiB VM |
| 205 | Built and tried on the Incus dev cluster (2026-12-01): `up.sh` from `main` set the limits on all three VMs without restarting k3s, and 40 `kubectl logs -f` at once, one per running pod of oup-site-1, all streamed, with 187 inotify instances on the node (134 before, against the old 128). Every node, compute or not, gets the inotify limits `fs.inotify.max_user_instances` 8192 and `fs.inotify.max_user_watches` 524288, or more where the node already has more, from `infra/node/sysctl.sh` (`/etc/sysctl.d/90-openupstream-node.conf`, applied at once). Every node setup runs it on every node and every run (`dev-cluster-incus/up.sh`, `dev-cluster-hetzner/up.sh`, `dev-cluster/k3s-single-node.sh`); production servers get it before k3s (`docs/self-hosting.md`) | putting them in `infra/swap/setup.sh` (it runs on compute nodes only, and is about memory); k3s or kubelet flags (neither sets these); kind's 512 instances; leaving Ubuntu's 128 | On the Incus dev cluster (2026-12-01) `kubectl logs -f` failed with "failed to create fsnotify watcher: too many open files": a compute node held about 154 inotify instances against Ubuntu's 128 per user, most of them root's (k3s 21, a few per containerd-shim), and the kubelet takes one more for each log it follows, also for `oup logs -f` ([ADR-0020](docs/adr/0020-node-memory-under-pressure.md), "Seen on the way"). 8192 and 524288 are the pair k3s's maintainers and Red Hat's bug for this error give ([Red Hat bug 1735661](https://bugzilla.redhat.com/show_bug.cgi?id=1735661)); kind's known issues name 524288 watches with 512 instances ([kind](https://kind.sigs.k8s.io/docs/user/known-issues/#pod-errors-due-to-too-many-open-files)), which a node with many pods outgrows. The limits only cap what root's processes may hold: an instance or watch costs kernel memory (about 1 KiB a watch) only while in use, and customers' code runs under gVisor, whose inotify stays inside the sandbox. Never lowered: the kernel sizes `max_user_watches` by memory, which on a large server can be above 524288. Costs: one more step in every node setup; a value once written stays (later runs read it back), so following a server's new memory or a lowered minimum takes deleting the file and a reboot first; another sysctl file setting these keys may undo ours at boot, which the script only warns about |
| 206 | The usage (decision 124) gives each Database of a Postgres server its own size: `GET /v1/projects/{id}/usage` adds `databases: [{id, name, storageBytes}]` to a server's entry (SDK 0.17.0, `DatabaseStorage`), from CloudNativePG's `cnpg_pg_database_size_bytes` (Postgres's `pg_database_size`) by pod and `datname`, on the server's fullest Postgres instance, as the server's disk; a Database is found by its `postgres_name` (`app` before decision 189). The dashboard shows it next to each Database's state, `oup usage` (CLI 0.11.0) as a row below its server with storage only. No allocation and no bar: a Database has no size of its own, its server's storage is shared | each Database as a Resource of its own in the usage (kind `database`, with empty CPU and memory); a share of the server's storage per Database; the volume's figure split by the Databases' sizes | a customer with several Databases on one server asks which one fills it. The figure is already scraped (decision 106) and only one query more per request. `database` already names usage before decision 189 and would carry CPU and memory a Database does not have. The Databases do not add up to the server's storage: the WAL, Postgres's own databases (`postgres`, `template1`) and free space are the server's, which the dashboard's tooltip and the CLI's docs say; on projectmatch-test (2026-12-01) its two Databases held 12 MB and 8 MB of a 690 MB volume, the rest mostly WAL. Costs: a fourth Prometheus query per usage request; a Database added or deleted between the request's two reads of the rows is left out of that answer |
| 207 | A Postgres server's storage in the usage is split into its Databases, its WAL and the rest: `GET /v1/projects/{id}/usage` adds `walBytes` to a server's entry (SDK 0.18.0), from CloudNativePG's `cnpg_collector_pg_wal{value="size"}` on the server's fullest instance, like its disk and its Databases (decision 206); the rest is what is used beyond the Databases and the WAL (Postgres's own databases, temporary files, the filesystem), never below zero as the figures may come from different instances. The dashboard writes it below the Storage bar (`20.0 MB Databases · 577 MB WAL · 94.0 MB other`, with a tooltip saying what WAL and other are), `oup usage` (CLI 0.12.0) as `WAL` and `Other` rows below the server's Databases; neither shows a split unless all of it was measured | only the per-Database rows (decision 206), leaving the gap unexplained; the API sending all three parts, including the rest; `pg_database_size` of all databases as one "data" figure (Postgres's own databases counted as data) | on projectmatch-test (2026-12-01) the server used 691 MB for 20 MB of Databases: 577 MB were WAL, held by CloudNativePG's default `wal_keep_size` of 512 MB, which a customer cannot shrink by deleting data; without the split they would try. RDS likewise reports its WAL's disk use as a metric of its own (`TransactionLogsDiskUsage`). The rest follows from the three figures the API already has, so it sends none of its own. Costs: a fifth Prometheus query per usage request; sizing the WAL for small servers (`wal_keep_size`, `max_slot_wal_keep_size`) was decided later by decision 210 |
| 208 | (Since decision 261 within a budget of €1 a day.) Sessions that work on branches at the same time each get a cluster of their own. A branch that needs one takes a Hetzner dev cluster named after its pull request (`NAME=pr-<number> infra/dev-cluster-hetzner/up.sh`): the name is in every resource's name, in the label `cluster=…` that the firewall and `down.sh` select by, and in front of the domains, so any number run at once and `down.sh` deletes its own cluster only (before, it deleted every server labelled `openupstream=dev`). The Incus dev cluster keeps taking `main` only (decision 176). A load test runs on the Incus host, with the host to itself: `infra/dev-cluster-incus/load-test-cluster.sh up pr-<number>` takes the host lease, stops the long-lived cluster (`power.sh`: Databases hibernated, then the VMs) and creates three VMs of the same sizes for any commit; `down` deletes them, starts the long-lived cluster and releases the lease. The lease has one holder: the Incus profile `oup-host-lease` on the host, whose creation is atomic, with holder and expiry (3 hours, renewable) in its config; while it is held, `up.sh`, `snapshot.sh create` and `restore` and `power.sh start` refuse for every other cluster. An expired lease is not taken over: `take` names the holder, and `load-test-cluster.sh down <holder>` puts the host back first | a small branch cluster on the Incus host beside the long-lived one, behind the same lease (free, one at a time; chosen first and dropped for the memory); branches taking turns on the long-lived cluster with a snapshot before and a restore after (reverses decision 176, its apps lose what they wrote meanwhile); load tests on Hetzner Cloud; a lock file on one machine, or a Kubernetes Lease in the long-lived cluster, which is stopped during a load test; a lease the next session takes over at expiry | the host has 30 GiB: on 2026-12-01 the long-lived cluster's VMs (10 + 10 + 4 GiB) used 10 GiB inside, and a platform alone needs about 5 + 5 + 3. Shrinking the long-lived cluster to make that room left no node with the 3 GiB of a ProjectMatch scraper run beside a second ProjectMatch install, and the limits would have added up to more than the host has. A Hetzner cluster costs about €0.20 an hour, runs beside any number of others and is reachable from the internet. Shared cloud VMs give no numbers to compare, so load tests stay on the host, where every session's `incus` already goes: the lease lives there and survives the stopped cluster. Costs: a session that dies leaves a cluster billing until someone sees it (`hcloud server list --selector openupstream=dev`), or the long-lived cluster stopped until the lease expires and someone runs `down`; the long-lived cluster's apps are down during a load test; load tests queue |
| 209 | An Account's month whose usage comes to less than €1.00 net in all is not charged and gets no invoice; from €1.00 the whole amount is charged, so the bill has no jump. A waived month is not carried over to the next, and its usage is still metered and shown. Egress (`egress_gb`) is priced at net €0.010 per GB, with no free allowance. Both live in the private billing service (decision 77) like the other unit prices; a payment method is still needed before the first Resource (decision 78). Settles the small amounts of Open question 18 | a minimum of €1 a month (bunny.net's $1); carrying amounts over until €5 or three months (Hetzner: €10 or three months); a plan fee of €5 that includes €5 of usage (Railway; Vercel's is $20); waiving months under €5 (Fly.io's $5, undocumented); egress at €0.02 per GB (Fly.io, Koyeb), with 100 GB free per Account (Vercel, Koyeb), or free (Cloudflare R2) | Mollie charges €0.35 per SEPA debit and €0.25 + 1.8% per consumer card payment (December 2026), and a SEPA chargeback about €10, so a static site's €0.10 a month costs more to collect than it brings. A waived month needs no invoice, no VAT accrued on amounts not yet invoiced and no minimum to show next to the prices (Preisangabenverordnung), and what it gives away costs us almost nothing: traffic on the dedicated servers is unmetered (decision 16) and their NVMe mostly empty (decision 202). Carrying over still invoices a €0.10 site €0.30 a quarter, below the fee; a minimum or a plan fee makes a small site cost as much as elsewhere or more, against paying for what is used. €0.010 per GB is the price of bunny.net's CDN, Scaleway, Backblaze and DigitalOcean and a fifteenth of Vercel's and Render's; free egress would leave nothing to deter a customer from filling a server's shared 1 Gbit/s uplink, which at this price bills about €3,000 a month. Costs: up to €0.99 an Account a month given away, once per Account for someone with several (each needs a payment method of its own); usage just below €1 pays nothing and just above pays in full; a static site with real traffic costs what it would behind bunny.net, not less; two more rules in the billing service |
| 210 | A Postgres server keeps `wal_keep_size` of 3% of its storage, at least 64 MB and at most 512 MB, and `max_slot_wal_keep_size` of a fifth of its storage; a development server keeps `wal_keep_size` 0 (`walParametersFor` in `operators/src/databases/manifests.ts`). Both take effect on a reload, so a resize or this change never restarts Postgres (tried on CloudNativePG 1.31.0-rc1 in k3s, 2026-12-01: accepted by the webhook, shown by `pg_settings`, a change applied with the same postmaster start time). Settles Open question 47 | CloudNativePG's 512 MB and no cap (as before); `wal_keep_size` 0 on every server; a fixed cap in MB; `max_slot_wal_keep_size` left unlimited with only an alert | a production standby has an HA replication slot and restores from the archive what the slot no longer holds, so kept WAL only shortens a standby's catch-up; 512 MB was more than a small server's data and counted towards its storage (decision 207). Unlimited, a slot of a standby that falls behind (its Site dark for long) fills the volume and stops the primary; capped, the standby loses its slot and reads the archive instead, which [CloudNativePG recommends](https://cloudnative-pg.io/documentation/current/replication/#capping-the-wal-size-retained-for-replication-slots). A development server has no standby and no archive, so kept WAL serves nothing. Costs: a standby behind by more than a fifth of the storage replays from the archive, slower than streaming |
| 211 | Functions are billed by requests and CPU time: `function_requests` at net €0.20 per million and `function_cpu_ms` at net €0.02 per million, the 1 ms ticks a request's guest runs through (waiting on the network costs at most one tick per wait). A request's memory, up to its Function's limit, and its wall time are included; the maximum wall time (`timeoutMs`) falls from 15 minutes to 60 s, the default staying 30 s, so one request holds at most 512 MB for a minute. The response bytes are billed as `egress_gb` like any Route's (decision 114); what a Function fetches from its origins or the internet is not billed (decision 16). Metering: the runner counts each Function's requests and CPU ms as Prometheus counters, and the metering pass turns each hour's increase into usage events, as it does for Traefik's bytes. Settles Open question 29 | CPU time only; requests and GB-seconds of memory over wall time (Lambda, Lambda@Edge, Scaleway, Cloud Run); all three; requests only (CloudFront Functions); €0.10 and €0.01 per million (CloudFront Functions' request price); €0.30 and €0.02 (Cloudflare Workers without its $5 base fee); keeping the 15-minute maximum (Lambda's); a 30 s maximum (Lambda@Edge's origin side); a budget of memory × time per request | requests and CPU are what the edge platforms bill (Cloudflare Workers, Fastly Compute, bunny.net Edge Scripting): a router or proxy in front of a Bucket mostly waits, and billing wall time would charge for the waiting, which makes Lambda@Edge the dearest of them for a busy site. Each request costs Traefik time, an instantiation and a log line kept in Loki whether its guest runs or not, which a price per request pays and CPU alone would not. These are bunny.net's prices without its minimum: a quiet test project (10,000 requests at 1 ms) comes to €0.002 a month, waived (decision 209), a busy site (10 million at 2 ms) to €2.40, against $0.80 at CloudFront Functions (no network calls, CPU capped near 1 ms), $5 at Cloudflare and $9.13 at Lambda@Edge (December 2026). CPU at €0.072 a core-hour is about seven times a reserved core's cost (decision 198), for CPU nobody reserves. With memory not billed, the deadline is what bounds it; 60 s still sends 50 MB at 10 Mbit/s. Costs: concurrent requests can still fill the runner's memory, which admission must bound (Open question 30, settled by decision 227); long polling, server-sent events and long downloads through a Function stop after a minute and belong on a Service or a Route to the Bucket; two more units and prices in the billing service, and counters in the runner |
| 212 | The product's name for customers is **Front Functions** (a Front Function: code in front of your site), on the website and in its docs; Function stays the short form and the name in the API (`/functions`), `oup function`, the SDK and the code, as AWS's CloudFront Functions are functions in its API | Edge Functions (Vercel, Netlify, Supabase); Site Functions; Route Functions; Functions alone | the name says where it runs, and AWS's customers know the pattern from CloudFront Functions. "Edge" would claim a CDN we do not have (sites are served from Germany, and the static sites page says "No CDN"), which is why the glossary avoids it; Site Functions misleads in front of a Service, Route Functions names a concept of ours a newcomer does not know, and Functions alone says nothing about where it runs and is hard to search for. Costs: "front" can be read as frontend, browser code; it undersells a Function that is a small backend of its own at `/api`; it is close to AWS's product name, though made of plain words |
| 213 | How invitations (decision 142) are built. The control plane sends their e-mails itself, through SES with madAuth's send-only key as `MAIL_FROM` (`MAIL=ses`, or `log` on a dev cluster; without it inviting answers 503), linking to the dashboard's `/invitations#<token>` page. The token travels in request bodies only: `POST /v1/invitations/lookup`, which needs no sign-in and shows the Account, the inviting owner and the role or grants so someone new can sign up with the address filled in; `accept` and `decline`, which need a session or `oup login` with the invited address. The e-mail is sent after the row is stored, and a refused e-mail deletes the row and its count (a refused resend puts the old token back), so an owner never sees an invitation that went nowhere. The limits count e-mails in `invitation_mails`, under a lock on the Account's row: 20 a day per Account, one an hour per address across all Accounts. The sidecar asks `GET /internal/v1/invited/{sha256}` with the hex SHA-256 of the lowercased address, and refuses when the control plane does not answer. The dashboard and `oup member invite` invite with a role; grants alone go through the API | the madAuth sidecar sending them (it has the mail settings, but the control plane holds the invitation); a token in the URL path or query (server and proxy logs keep it); an invite shown as sent while its e-mail failed; the per-address limit per Account (a recipient could be mailed by every Account once an hour); the address in the internal URL (logs, and it is personal data); allowing sign-up when the control plane is unreachable | the invitation's state and the token's hash live in the control plane's Database, so the e-mail goes out where the row is written and a failure undoes it at once; the token is the only secret, so nothing that logs URLs may see it; GitHub and Vercel likewise show the invitation before sign-in and only let the invited address accept. Costs: the control plane needs the SES key (it had it for the waitlist), and an address invited by several Accounts in one hour waits for the second e-mail |
| 214 | How Account tokens' source ranges and expiry warning (decision 144) are built. Ranges: `sourceRanges` on a token, at most 20 CIDR blocks (`cidr[]`), a single address stored as `/32` or `/128`, a range with bits set beyond its prefix refused with the range meant; empty means anywhere. The check runs in the query that finds the token (`inet <<= any(...)`), after the secret matched, so an unknown secret learns nothing about the ranges; outside them the request is 403, the tunnel's ForwardAuth included. The client's address is the last entry of `X-Forwarded-For`: Traefik keeps no such header from a client it does not trust and appends the address it saw, and ForwardAuth passes the client's along; a request without one is refused. Checked on the Incus dev cluster (2026-12-01, Traefik's access log): API requests from the LAN arrive with the client's own address through the hostPorts, while a customer pod calling its own app through the node's ingress shows the pod network's gateway (`10.42.0.1`), so a token used from inside the platform matches that, not its node. Warning: a cleanup step claims each token that expires within 14 days (`expiry_warned_for`, set in the claim itself, so it is sent once per expiry) and e-mails every owner through the control plane's `MAIL`; a token whose expiry was set less than 14 days ahead (`expiry_set_at`, at creation and each roll) gets none, and one none of whose e-mails went out is claimed again by the next pass. `oup token from <name> <range>…\|anywhere`, `--from` on `oup token create`, and a From column on the dashboard | the leftmost `X-Forwarded-For` entry (any client can write it) or `X-Real-Ip` (ForwardAuth may not carry it); allowing a token without a known address; ranges checked before the secret; a warning for every token, also those made to last a week; warning the Member who created the token (it belongs to the Account, and that Member may have left); a second warning a day before | the address Traefik itself saw is the only one nobody else can set, as only Traefik reaches the API (decision 89); failing closed keeps a leaked token useless off its ranges. GitHub's and Fly's IP allow lists and AWS's `aws:SourceIp` condition work the same way. A short expiry is a choice, and its warning would be noise; owners are who can roll it. Costs: a token used from a pod inside the platform needs `10.42.0.0/16` in its ranges, and once an address a request came through could be a proxy in front of Traefik (Open question 2's front), it has to send PROXY protocol for the ranges to keep working |
| 215 | The waitlist belongs to the website ([ADR-0021](docs/adr/0021-website-owns-waitlist.md)): the form (`/waitlist/`), the privacy notice and the Impressum are pages of `website/`, a Bucket behind a Route like any other site. Every page asks the public `GET /v1/signup` (`{signup: open\|closed}`, any origin) of the console it was built for (`CONSOLE_URL`) and shows "Join the waitlist" or "Create an account". The form posts to the control plane's waitlist under `/waitlist` of the platform domain, which keeps the answers, the confirm and remove pages and the e-mails; it runs with `SIGNUP=closed` and needs `WEBSITE_URL` and `MAIL`. The consent text is `control-plane/src/waitlist/consent.ts`, built into the site, and the form sends its version, which must match. The Impressum is the text file `IMPRINT_FILE` at build time (`WEBSITE_IMPRINT` in CI). Supersedes decision 132 and the waitlist's host of decision 123; `WAITLIST_DOMAIN`, `WAITLIST_URL`, `WAITLIST_IMPRINT`, `WAITLIST_MAIL` and `WEBSITE_PROJECT_ID` are gone | a waitlist setting per website deploy or per Bucket; `WAITLIST_DOMAIN` alone, independent of `SIGNUP`; a Route target "waitlist" any Project could use; the form posting with a script; the Impressum committed as a page | blocking sign-ups is madAuth's and storing addresses needs a server, so only the switch and the pages can move: reading `SIGNUP` keeps one switch, and the site never says the opposite of the console; a deploy flag could. The website is then one Bucket with one URL, on any Domain, with no host claim, Route priorities or second certificate; opening sign-up needs no deploy. A plain form keeps the waitlist working without script. Costs: the answer pages are on the console's host, not the website's; the site is built per installation (`CONSOLE_URL`); a page shows the waitlist for a moment before an open answer arrives, and also when the API is down; site and control plane must be deployed with the same consent text; the Impressum is a build setting, not a file in the repository |
| 216 | How the Function API (decision 159, Build order 8 step 3) is built. A component is uploaded on its own, `POST /v1/projects/{id}/function-components` with its raw bytes (`application/wasm`, at most 32 MiB, refused unless its first 8 bytes are a component's: a core module gets a 400 that names `wasm32-wasip2`), and kept per Project in the control plane's Database, keyed by `sha256:<hex>` of its bytes (`function_components`, so the same bytes again are the same row); a Function names it by digest. A component no Function names is deleted a day after its upload. A Function has `memoryMb` 1–512 (default 64), `cpuMs` and `timeoutMs` 1–60000 (defaults 50 and 30000), the runner's own ranges, checked by the API and the schema; at most 64 origins, names of the Project's Buckets and Services (a Service with a port), kept by foreign key in `function_origins`, so a named Bucket or Service is not deleted (409 naming the Functions) and the Service keeps its port; an origin Bucket gets Garage website access in the transaction that names it and keeps it while a Route or a Function uses it. Its environment is the Secrets and Variables it names, as for a Service (decision 170), in its own Kubernetes Secret `fn-<id>-env`; this replaces ADR-0010's "the Project's Secrets". A Route may target it (`routes.function_id`, `target: {kind: 'function', functionId}`), and a routed Function is not deleted. The Functions operator reads `GET /internal/v1/functions` (`FUNCTIONS_CALLERS`, a long-poll); the runner fetches components from a port of the control plane of their own, 8085, without credentials, which only the namespace `function-runner` reaches. Upload and creation need a role, as for a Service; a Hold refuses both ([ADR-0010](docs/adr/0010-functions.md)) | the component in a platform Bucket by digest (ADR-0010's plan and Build order 8's); an OCI registry (the components as artifacts, as wasmCloud and Spin do); the component inline in the create call, base64 in JSON; a Function getting all of the Project's Secrets; origins as plain names checked when the runner's file is written | one transaction writes the Function's row and makes sure its component is there, so no Function ever names a component that is missing or half-written, and no orphan object needs a cleanup across two systems; the components are backed up and restored with the control plane's Database, with nothing else to restore; and the control plane needs no credentials to a platform Bucket, nor the runner any to fetch from one. An upload of its own keeps the create call JSON and lets a digest be reused across Functions and retries; base64 adds a third to 32 MiB. Naming Secrets per Function keeps what one definition reads out of another's reach, as decision 170 does for containers. Foreign keys make a dangling origin impossible, where a name checked later would break a running Function. Costs: every component's bytes in the Database, its WAL and its backups (32 MiB at most per upload, kept a day when unused); a 32 MiB cap, above which a component needs a Bucket after all; the current Routes operator skips Routes to Functions until the Functions operator serves them (`functionRoutes` apart from `routes` in `DomainRouting`) |
| 217 | How Functions reach the runner (decision 159, Build order 8 step 4). The runner's configuration is the Kubernetes Secret `function-runner-config` in `function-runner` (key `functions.json`), not a ConfigMap, since each Function's environment carries the values of the Secrets it names; `platform.sh` creates it empty once and the Functions operator (`OPERATOR=functions`, ServiceAccount `functions-operator`) owns it: each pass (every 30 s, on the Functions' long-poll and on a node change) reads `GET /internal/v1/functions`, each Function's `fn-<id>-env` (one not written yet leaves its Function out of that pass) and the nodes' addresses, and writes the Secret only when its text changed. A Function's environment is its Secrets' values with its Variables over them, as in a Service's container; a Bucket origin is Garage's website endpoint with the Bucket's name as Host, a Service origin `svc-<id>.project-<id>.svc.cluster.local:<port>`, as the Routes operator addresses them. Components are not in the Secret: the configuration names each by `digest` and `projectId` with a top-level `componentsUrl`, and the runner fetches a missing one from the control plane's components port (decision 216), refuses a body whose SHA-256 is not the digest, writes it atomically to `/components/<project id>/<hex>.wasm` in its emptyDir, retries a failed fetch every 10 s while the Function stays on what it had, and removes files no Function names. NetworkPolicies: the runner's static egress gains the control plane's pods on 8085 and the pods of customer Projects' namespaces (by the Project label); the operator applies `function-runner-nodes` (the nodes' addresses on 80 and 443 only, decision 105) and, in each Project whose Functions name a Service, `function-origins`, admitting the runner's pods to those Services' pods on their ports, pruned when no longer needed; the runner's own check keeps one Project's Function off another's Services (ADR-0010). The Routes operator serves `functionRoutes`: an ExternalName Service `function-runner` per Project with such a Route, a Middleware `fn-<id>` setting `x-oup-function` (overwriting a client's), one IngressRoute per Domain and Function, path unchanged | a ConfigMap with the Secrets' values in it (readable by every role that reads ConfigMaps, and shown in full by `kubectl describe`); a sidecar syncing the configuration and components from a platform Bucket (decision 216 keeps components in the control plane's Database, and the runner would need Bucket credentials); components inside the ConfigMap or Secret (an object holds at most 1 MiB, so one larger component, or a handful, would not fit); a PersistentVolume of components (one per replica in two Sites, or a ReadWriteMany volume we do not have, and a volume to provision for a cache); one policy per origin Service; the operator reading every Secret by `list` | a Secret is the object Kubernetes and its RBAC treat as secret, and the runner mounts it like the ConfigMap it replaces; content-addressed fetching keeps the configuration small whatever the components weigh, the digest check means a replica runs exactly the bytes the Function names, whatever answered the fetch, and an emptyDir refilled from the control plane needs nothing provisioned; writing only on change keeps the kubelet from re-syncing and the runner from reloading every 30 s. Costs: the operator may `get` any Secret in the cluster (RBAC cannot select Project namespaces by pattern), though never list or watch them; a restarted replica serves a Function only after fetching its component (a 404 meanwhile, at most one fetch per component); the kubelet takes up to about a minute to bring a changed Secret to the pods; one `function-origins` policy per namespace admits the runner to each origin Service's pods on every origin port of that Project, not only its own |
| 218 | How Functions are metered (decision 211, Build order 8 step 5). The runner keeps two Prometheus counters per Function, `oup_function_requests_total` and `oup_function_cpu_ms_total` (labels `function`, its id, and `project`, from its configuration), counted when a request's instance is done: every outcome is a request (an answer, a failure, a used-up budget, a timeout), with the ticks it ran through, the `cpuMs` of its log line. A configured Function's series start at 0, so its first requests are an increase; one removed from the configuration drops its series. They are served in Prometheus's text format on a listener of their own (`METRICS_LISTEN`, port 9090 in the manifest), never on the request port, which Traefik reaches; the NetworkPolicy `metrics-from-prometheus` in `function-runner` admits only Prometheus's pods to it, and the PodMonitor `function-runner` scrapes both replicas. The metering pass asks `sum by (function, project) (increase(…[1h]))` at each hour's end (a runner's restart is a counter reset, which `increase` handles) and writes one event per Function and unit (kind `function`), under the Project of the Function's row, or of the `project` label when the row is gone (a Function deleted within the hour), as a deleted Service's last hour is billed from its pods' namespace. A Function's response bytes are `egress_gb` through its IngressRoute `domain-<id>-fn-<id>`, whose rule Traefik names as it names a Bucket's (both are an ExternalName Service in the Project's namespace). `GET /v1/projects/{id}/usage` lists each Function (kind `function`, no instances) with `lastHour`, its requests and CPU ms over the last hour from the same counters; `oup usage` prints them in a table of their own. A migration adds the units and the kind to `usage_events`' checks | parsing each request's log line (`"msg":"request"`, with its `cpuMs`) from Loki; the runner sending usage events to the control plane itself; the counters on the request port; labels with the Function's id only, attributed through its row alone; a series per Function and outcome | the counters are what metering already does for Traefik's bytes (decision 114) and what OpenFaaS's gateway (`gateway_function_invocation_total`) and Knative's queue-proxy (`revision_request_count`) expose: one cumulative count per function that any scrape, retry or restart reads again without double counting, where log lines can be dropped under load or by Loki's retention and limits (log volume is not a bill), and a push from the runner needs a write path, retries and idempotency of its own into the control plane, from a namespace that runs customer code. The `project` label keeps a deleted Function's last hour billable and lets the usage API ask one Project's series without a join. Costs: two series per Function and replica in Prometheus (≈ 4 per Function), dropped when the Function is; requests between a replica's last scrape and its exit are lost (at most one scrape interval's, ≈ 30 s); `increase` extrapolates to the hour's edges, so a quantity need not be whole; a Function that never had a request in a replica's life has its 0 series, which costs a series but no event |
| 219 | How a Function's log is built (decision 159, Build order 8 step 6). `GET /v1/projects/{id}/functions/{id}/logs` is the log stream of decisions 21 and 103 (`tail`, `follow`, the same limits and NDJSON entries) over the shared runner's pods (namespace `function-runner`, label `app.kubernetes.io/name=function-runner`), with a filter: a line is kept only when it parses as a JSON object whose `"function"` equals the Function's id, and is rewritten as text: the request line (`"msg":"request"`) as `request <outcome> (<ms> ms, <cpuMs> ms CPU)` (with the status since decision 236), a stdout or stderr line as it was written, `droppedBytes` as how much was dropped past the 64 KiB a request keeps, and a component that does not load as `cannot load the component: …`; any other shape, another Function's line and the runner's own are dropped (`src/functions/logs.ts`). `tail` counts the Function's own lines over all replicas, looked for among each replica's last 20 000 lines; with `follow` those come first, from a read of their own, and the followed read starts where it left off. The ClusterRole's `list` on pods and `get` on `pods/log` are cluster-wide, so no new grant | Loki, which Alloy fills with every pod's output (the runner's lines carry the id, so a query could pick them, and it keeps more than the pods); the runner writing each Function's output to a file or stream of its own, or serving it over HTTP; a filter on the id as a substring of the line; `tail` counting the runner's lines | the same path as a Service's log: nothing new to run, retain or secure, and the dashboard's and `oup`'s log views work unchanged. Loki is the platform's and the customer routes do not query it (decision 21 keeps nothing for customers); a per-Function output would need storage and rotation in a runner that holds no files. Parsing and comparing the field, not searching the text, keeps a line that merely mentions an id, or another Function's output that prints it, out. Costs: each request reads up to 20 000 lines per replica (a few MB), so on a busy runner a quiet Function's older lines are not found; what the kubelet has rotated away or a replaced runner pod wrote is gone, as for a Service; a followed stream parses every Function's lines on the control plane and holds one connection per replica; the request line had the outcome, not the HTTP status, which the runner did not log (it does since decision 236) |
| 220 | Postgres major versions, built ([ADR-0022](docs/adr/0022-postgres-major-versions.md)): a new Postgres server is created on the major its customer picks (`postgresVersion` in `POST …/databases`, `oup pg create --postgres-version`, the dashboard's form), one of 17, 18 and 19 (`POSTGRES_VERSIONS`), by default 18, the newest major past its first minor release (the default moves to 19 with 19.1). A restore runs the major of the backups it reads. The major is shown wherever a server or Database is. The DatabaseConfig names CloudNativePG's `standard` trixie image of each major, pinned by digest (`postgresImages`), and the operator refuses to start without one for every offered major; 17 keeps its digest, so no server restarts. A major leaves the list a year before its end of life; customers are told at least six months ahead and upgraded in an announced window before it (not built: 17 ends in November 2029). The platform's own servers stay on 17. Changes decision 162, where every new server got the newest major; settles Open question 12 (`images/postgres` dropped) | only the newest major (decision 162 as written; 19.0 would be every new server's default before its first fix); 15 to 19 as RDS and Cloud SQL (15 and 16 end in 2027 and 2028); 19 as the default; CloudNativePG's `ClusterImageCatalog` (a second list to keep in step, every Cluster moved to a catalog reference); our own image with pgvector | customers moving from another provider's 17 or 18, or whose extensions lag, need to match their major; most providers default to 18 and offer 19 only once 19.1 is out (Neon offers it now). Three majors is what decision 162 allowed: each is an image to keep pinned and an end of life to carry. `pg_dump` from an older major restores into a newer one, so a migration needs no older major. The `standard` images ship pgvector for every major. Costs: three images; a customer who picks 19.0 takes its early bugs; the end-of-life notice still to build |
| 221 | A Postgres server's major upgrade, built ([ADR-0022](docs/adr/0022-postgres-major-versions.md)): `PATCH …/postgres-servers/{id}` or `…/databases/{id}` with a newer `postgresVersion`, on its own, only from `ready`, never down (`oup pg upgrade <name> <major>`, `oup pg server upgrade`, the dashboard's Upgrade button). The operator gives the Cluster the new major's image and, in the same change, Barman's `serverName` `<cluster>-pg<major>` (the major a server was created with keeps the Cluster's name, `archive_version`); CloudNativePG stops the instances, runs `pg_upgrade --link` and clones the standby again, and the API reads `upgrading` while `status.pgDataImageInfo.majorVersion` is older or its phase says so. The ScheduledBackup is removed meanwhile and created again afterwards, which takes the new major's first base backup at once. A restore to a time before the latest upgrade reads the previous major's archive into a server on that major, up to the upgrade; that archive (and any older) is deleted the retention window after the upgrade finished, and every major's with the server. The control plane's cleanup pass follows each upgrade until the Cluster runs the new major (finished) or CloudNativePG's `<primary>-major-upgrade` Job failed: then it gives the server its previous major back, which CloudNativePG takes as the rollback, and the API shows `failedUpgrade` until the next upgrade. Builds decision 162. Tried on a Hetzner branch cluster (2026-12-01, CloudNativePG 1.31.0-rc1): servers created on 17.11, 18.7 and 19.0, pgvector 0.8.7 in each and a second Database set up on 19; 17 to 18 through the API took 75 s from the request to `ready` (`pg_upgrade` Job labelled `cnpg.io/cluster`, standby cloned again), the data and pgvector intact, the archive `…-pg18`, the ScheduledBackup back 25 s later with the new major's base backup; a restore to before the upgrade came up on 17 from the old archive, one to the latest on 18, a time in the gap was refused with the bound; 17 to 19 directly took 100 s. A failed `pg_upgrade` was not provoked | one archive across the upgrade (CloudNativePG warns timeline 1 of the new system overwrites the old WAL); no restore to before the upgrade; logical replication into a new server (new connection details, decision 162); a failed upgrade left to a runbook (the server stays down); renaming the ScheduledBackup per major; a database-side flag instead of reading the Job | CloudNativePG documents the upgrade, the `serverName` change and the rollback by the old image ([its docs](https://cloudnative-pg.io/docs/current/postgres_upgrades)); RDS restores to before an upgrade on the old engine. Costs: minutes of downtime for every Database on the server, which PgBouncer cannot bridge; no restore point from the upgrade until the new first base backup; the old archive kept up to 14 days (28 after a second upgrade), and only the previous major restorable; `ANALYZE` afterwards (statistics are not carried over); the failure path tested against a fake Kubernetes, a real `pg_upgrade` failure not provoked; the control plane reads each upgrading server's Cluster and Jobs every cleanup pass |
| 222 | The console's madAuth offers passkeys (signing in on their own, no second factor: the passkey's user verification is one), e-mail & password and the e-mail link, each with a **required** second factor (a passkey or the authenticator app, which is a second factor only), and Google and GitHub once an operator adds them as providers, with a required second factor too; SMS stays off. `PASSKEY_RP_ID` is the platform domain itself (`console.openupstream.com`, `incus.dev.openupstream.com`), set by `platform.sh`. The methods are applied by an admin with `infra/madauth/sign-in-methods.sh` and an admin API key; providers through madAuth's admin dialog, "Sign-in providers" in the dashboard. madAuth 0.7.9 | e-mail & password only; second factor optional or none; Google and GitHub without a second factor; the parent domain (`openupstream.com`) as the passkeys' domain; `platform.sh` applying the methods on every run with an admin API key kept in a cluster Secret | an Account holds customers' data and its owner's credentials reach every Project, so a phished password must not be enough, as AWS (MFA for root users) and GitHub (2FA for contributors) decided; a provider sign-in without a second factor would let a user with a password and Google skip it. Passkeys cannot be phished and are the easiest way in, so they need nothing more. The console's own host keeps every other page under the parent domain, a customer's included, from asking for console passkeys; it is permanent once users have passkeys. The methods live in madAuth's database, and a credential that can change them would sit in the cluster for one call a year; adding a provider takes an admin's session anyway. Costs: every user sets up a factor at their next sign-in, a lost factor needs an admin's reset, `register-cli.sh` works only before the admin has a factor, and Google and GitHub become parties to the sign-ins of those who choose them |
| 223 | The unit prices are published on the website's billing page, net and with German VAT (19%), per hour and per average month of 730 hours (a 31-day month bills 744), with a worked example of a production app at the default sizes (one Service replica of 256 MB and 250m CPU at burst 2×, a production Postgres server of 256 MB and 1 GB, a Bucket with 1 GB and 10 GB of egress): €9.81 net, €11.67 with VAT, in a 730-hour month. Services' and Jobs' memory (`memory_gb_hours`) is priced at net €0.010 per GB-hour, recorded here for the first time; the other prices are decisions 198, 200, 201, 202 and 209. Front Functions' prices (decision 211) are on it too. Replaces the page's "unit prices are not published" | prices only once invoicing starts; the example alone, marked as preliminary; net prices only | a production app with a standby and point-in-time restore for about €12 a month is the offer to show, and it can only be shown with the prices; the prices are public in this table already. German price rules (Preisangabenverordnung) expect consumers to be shown the price with VAT, so both columns are shown. Costs: a public commitment that is awkward to raise later; every unit price change in the billing service must update the page |
| 224 | madAuth records the browser's address of each session from the last entry of `X-Forwarded-For` (`CLIENT_IP_HEADER=x-forwarded-for`, set by `platform.sh`): Traefik drops the header a client sends and appends the address it saw at the node's hostPort, as decision 214 found for source ranges | no header, so madAuth records the address of the Traefik pod that forwarded the request; `X-Real-Ip` | without it every session in a user's "Sign-in methods" and an admin's session list shows the ingress pod's address, so nobody can tell a stranger's session from their own; the last entry is the one the nearest proxy added, which no browser can forge, and the same header decision 214 already relies on, so a front with PROXY protocol later changes both in one place. The address is personal data: the console's privacy notice, once the hosted service opens, names it |
| 225 | A Postgres server's CPU stays as decision 151 built it, a request of 250m per GiB on each instance and no CPU limit, and the website says so wherever the CPU is mentioned ("a quarter core per GB guaranteed, no CPU limit, so it also uses idle cores"), next to providers that show one shared vCPU | a CPU burst per server as for Services (1×, 2×, 4×, offered where the limit is at least 0.25 core, 4× at today's price, 2× and 1× cheaper, six memory units); only 4×; 4× with a floor of 1 core | a limit never gives other Pods more CPU: their requests are their share under contention, and the scheduler gives it to them within milliseconds when they wake; a limit only keeps a Database off cores nobody else wants at that moment, and throttles all of its processes (backends, autovacuum, the checkpointer, WAL replay) together once its budget per 100 ms period is used, which at 256 MB with 4× (25 ms per period) turns a 40 ms query into about 115 ms. Postgres load comes in short bursts, so a lower cap mostly slows queries while saving a customer €3–4 a month at 1 GB; Services' reasons for a cap (gVisor showing the limit as the core count, a runaway program) do not apply to Postgres, which runs outside gVisor and only customer SQL. Neon, Supabase and RDS likewise tie CPU to memory with no choice. Costs: no fixed "up to N cores" figure to compare with, speed varies with how busy the node is, and a busy Database adds cache and memory-bandwidth contention for its neighbours on otherwise idle cores |
| 226 | One privacy notice, the website's (`/privacy/`), covers the website, the waitlist and the console: a person's login, sessions with their IP address, Google and GitHub sign-in, API keys, Memberships, invitations, the console's cookies and storage, logs (14 days) and backups (gone within three weeks), the providers, and that a Project's data is processed for its Account under a data processing agreement. The control plane reads `WEBSITE_URL` whenever it is set and answers `GET /v1/legal` (no token) with the notice's and the Impressum's addresses; the dashboard links both in a footer on every page, and none on an installation without a website. "Delete my login" (`/delete-login`) calls madAuth's account deletion (a sign-in within two minutes, the app's code when set up); madAuth's `user.deleted` then removes the person from every Account (decision 143). The dashboard holds it back while the person is the only owner of an Account with another Member or a Project. The notice has a date of its own; the waitlist keeps storing its consent text's version | a notice of the console's own in the dashboard, from a file per installation; deletion by e-mail to the operator, done by an admin; deleting the login also when it leaves another person's Projects without an owner | providers such as Hetzner, Scaleway and DigitalOcean keep one policy on their website for site and console; the website already owns `/privacy` and `/imprint` (decision 215), and the dashboard is one static build for every installation. Self-service erasure is what Art. 12(2) and 17 GDPR favour, and an admin's deletion would not revoke Google's access. The hold-back is in the dashboard only, so madAuth's API still deletes a login that owns Accounts, as before; an Account its owner leaves empty stays, with nobody in it. To be checked by a lawyer before the hosted service opens (Gate before the first invoice); the notice names no payment or invoicing provider until billing exists |
| 227 | Admission per Function (settles Open question 30). A Function has `concurrency`, 1–100, default 10: at most that many of its requests run at once in each runner replica, one replica per compute Site, so per Site (twice that while both Sites are up). One more is answered at once `429 Too Many Requests` with `Retry-After: 1` and a plain-text body naming the limit, without instantiating the guest and without counting it in `oup_function_requests_total` or `oup_function_cpu_ms_total` (not billed). Below it, the platform's own guard: each running request reserves its Function's `memoryMb` from the replica's pool, `MEMORY_POOL_MB` (1536 in the manifest), and one that does not fit is answered `503 Service Unavailable` with `Retry-After: 1` (our capacity, not the customer's limit), not run, not billed. Both refusals count in `oup_function_refused_total{function, project, reason="concurrency" \| "runner-full"}` on the metrics port and log a line with the Function's id, which its log shows (`refused: 10 requests already running (concurrency 10)`); the platform alert `FunctionRunnerFull` fires on any `runner-full` refusal in 10 minutes. A reservation is a guard released on every outcome (an answer, a failure, a timeout, a panic). The runner stays fixed at two replicas of 2 GiB (from 1 GiB), revisited with traffic numbers. The field is in the API, the SDK, `FunctionRow`, the runner's configuration, `oup function deploy --concurrency` and the dashboard's card | a memory pool with a share per Project (rejected: what a request gets would depend on what other Projects run, neither predictable nor repeatable); counting each instance's actual memory with wasmtime's limiter (a request refused in the middle, when it grows, unpredictable for the customer); a cap per Function and a cap per Project (two limits to explain and to set); a brief queue before the 503 (holds connections and memory in Traefik and the runner for requests that may still fail, and hides the overload); scaling the runner with an HPA (memory per replica is what fills, an HPA on it lags the burst, and a replica per Site is what Traefik in each Site reaches); 503 for the customer's own limit (Open question 30's first idea) | the models followed are Lambda's reserved concurrency (a cap per function, beyond it a throttle, 429 at the API) and Cloud Run's concurrency per instance (requests at once per instance, default 80, max 1000): one number the customer sets and can reason about, the same answer every time, whatever other Projects do. 429 tells the customer it is their limit and lets clients and CDNs back off by `Retry-After`; 503 for the pool says the platform is out of room, which is ours to fix and alerts. Refusing before instantiation costs no CPU, memory or log beyond one line, so a refused request is not billed. Reserving the configured `memoryMb` rather than measuring makes the guard exact and decided up front: a request admitted never fails for memory others use. 1536 of 2048 MiB leaves 512 MiB for the runner, its compiled components and buffers (39–120 MiB measured). Costs: the limit is per replica, so twice the number while both Sites are up and halved during a Site outage, when one replica serves everything; the guard can still refuse when many Functions run at their caps at once (e.g. three at 512 MB fill a replica), which is our capacity problem and alerts; about 2 GiB more node memory for the two runner replicas' limits, not billed; two more series per Function and replica in Prometheus (`oup_function_refused_total` by reason, from 0) |
| 228 | The website's home page compares list prices with Render, Fly.io and Railway at matching sizes (Postgres with a standby at 2 GB and 10 GB, an always-on Service of 2 GB with 1 CPU and with a quarter core at a 4× burst, egress per GB, workspace fees), dated, before VAT, each provider's prices in its own currency with the ECB rate of that day, notes on what each price includes and links to the providers' pages; it says where ours are not the lowest (shared-CPU machines, Cloudflare R2's free egress). The "Why openupstream" list names the design points: two regions at two providers, deploys and platform updates without downtime (decisions 146, 161, 163), no cold starts, the standby and CPU in the Postgres price, no plan or seat fees | our prices only, with no names; a dated table on the billing page; no price claim | named figures convince more than a general claim; comparative advertising in Germany must be objective and verifiable (§ 6 UWG), so every figure is dated and sourced and the comparison is re-checked whenever our prices change and at least every three months, and a figure that can no longer be confirmed is removed |
| 229 | (Since decision 234 the action takes `token-id`, an Account token with trust rules, and stores no secret.) Deploy from a Git repository happens in the customer's CI, not on the platform ([ADR-0023](docs/adr/0023-deploy-from-git-in-the-customers-ci.md)): a GitHub Action in this repository, `openupstream/openupstream/actions/deploy@<sha>`, builds the Dockerfile with BuildKit, pushes to the customer's registry (GHCR with the run's `GITHUB_TOKEN` by default, the repository's name lowercased), tags it with the commit SHA and deploys `<repository>:<sha>@<digest>` through `oup` (a version pinned in the action) to the Services and Jobs it names, Jobs first so a pre-deploy Job runs the new image, each waited for, stopping at the first failure. It changes only the image: the names must exist, checked before the build. Without names it only builds and pushes, giving the pinned image as output. A private image needs a long-lived read-only token as `pull-username`/`pull-password` (GHCR: a classic token with `read:packages`), not the `GITHUB_TOKEN`, which expires with the run. It authenticates with an Account token in a secret until OIDC trust rules (decision 145) exist. Dockerfile only; GitLab CI gets a documented job | a builder on the platform with a registry of ours and a GitHub App, as Render, Railway, Heroku and Koyeb run (BuildKit or buildpacks on their machines), or a remote builder per organization as Fly.io; `oup` building on the developer's machine, as Kamal; the action creating Services and Jobs from inputs | no customer code runs at build time on shared nodes, and no registry, builder, GitHub App or build minutes to operate and bill (decision 15 stands); GHCR comes with every repository; configuration kept in one place, `oup` and the dashboard, so CI holds no sizes or Secrets. Cost: the customer needs a registry and, for a private image, a token for pulls; a platform builder stays possible next to it (Open question 49) |
| 230 | A Service's rollout starts every new pod at once: `maxSurge: 100%` with `maxUnavailable: 0`, for `overlap` Services (decision 161); each old pod stops as a new one is ready, as before | one new pod at a time (`maxSurge: 1`, until now); Kubernetes' default (25% surge and 25% unavailable, which takes a pod away before its replacement is ready); a surge capped at a few pods | measured (Open question 38): a second replica made a deploy 2 to 3 s longer, and each further one would add as much, up to ten replicas. Starting all at once makes a deploy take as long as one pod's start, however many replicas, as a blue/green deploy at [Fly.io](https://fly.io/docs/launch/deploy/#deployment-strategy) or a new revision on Cloud Run. Costs: during a deploy a Service holds up to twice its CPU and memory requests (one replica more before) and its app opens twice its connections; new pods that find no room wait until old ones have gone, since no old pod stops before a new one is ready. A version that crashes at start now crashes in every new pod instead of one, with the old pods still serving. The new pods spread over the Sites among themselves (`matchLabelKeys: pod-template-hash`). Metering counts every running pod's minutes, a rollout's too (decisions 193 and 195): each replica overlapped its replacement before as well, one after another, so a deploy is billed the same pod minutes as before, at once instead of in a row |
| 231 | `infra/dev-cluster/dns.sh` leaves a compute node out of DNS when it is named in `DNS_WITHOUT` (node names) or cordoned: no record for it, and its existing ones deleted after the other nodes' are written. It changes nothing and fails when no node would be left, and when `DNS_WITHOUT` names no compute node. Node maintenance takes a node out with `DNS_WITHOUT` in step 2 and puts it back with a plain run after the uncordon | cordoned nodes only, as Open question 31 put it (the runbook takes the node out of DNS two steps before the cordon, since the cordon makes CloudNativePG switch the primaries over without the Pooler paused, so a cordon cannot be what takes it out); `DNS_WITHOUT` only (an install script run during the work, `ingress.sh` or `garage.sh`, would put the node back); a `--without` flag (the script's other settings are environment variables); a node label or annotation that the script reads (a second state to remember to remove); the runbook's `curl` calls kept | the manual step listed and deleted records by id in two zones, the one step of the runbook where a slip deletes someone else's record or the last one of a name. The script touches only its own names, writes before it deletes and refuses to leave a name without a record. A cordon is the cluster's own sign that a node is being worked on, so reading it costs no new state; a node cordoned for another reason is also taken out, which is safe while another node serves |
| 232 | Equal calls on a Key within a minute are one record: the same Service or Job, Key version, operation, outcome and context in the same minute add to one row's `calls`, whose time is the first call's (an upsert on a unique index over those columns, the minute and a hash of the context; rows from before stay as they are). The API's `calls` field, `oup key log` (`ok ×1200`) and the dashboard show the number. Narrows decision 169, which recorded every call as a row of its own; nothing it records is lost but the second of each repeated call | a row per call (decision 169, until now); a cap of rows per Key with the oldest going first; a budget of detailed records per Key and day, counted without context beyond it; one record per minute only above some rate; a table partitioned by day; a Database of its own for the records (the last four stay candidates for what is left, Open question 34) | a Service that encrypts with one context, or none, at the rate limit wrote 1200 rows a minute that differed only in their time; now it writes one per operation and version, 43,200 a month instead of 50 million. The record answers the question it is kept for, what was decrypted by whom after a Service was taken over, as before: every context, caller, outcome and version still has its row and its count. A cap or a budget would let a taken-over Service push out or blur the record of what it did, so neither is taken; always per minute, not only above a rate, keeps one code path and one meaning of a record. AWS CloudTrail and Vault's audit device write an event per call, into log storage the customer runs or pays for; these are rows in the control plane's own Database, which is why equal ones are grouped. Every call still leaves its trace before it is answered. Costs: an upsert instead of an insert on each call, on a row that is updated up to 20 times a second (no indexed column changes, so the updates stay in the page); calls that each carry their own context are still a row each, and each such row is larger than before by the hash (32 bytes) and its entry in the second index |
| 233 | A private address per Service. A Service with a port is reachable from the Services and Jobs of its Project at `http://<service name>:<port>`: a second Kubernetes Service named after the Service, next to `svc-<id>`, on its declared port, which the pods' DNS search list resolves inside their own namespace only. Every pod of the Project may call it, as `project-isolation`, `service-egress` and `job-egress` already allow; no policy changes. Plain HTTP and not through Traefik. A worker (no port) has no name. A new Service may not take a name the platform uses in the namespace (`function-runner`, `garage-web`, the database tunnel's, or one starting with `svc-` or `db-`); an existing Service with such a name gets no private name, nor does one in the platform's own Project, whose namespace holds the control plane's Kubernetes Services. The API shows it as `privateUrl`. Settles open question 42 | `<service>.internal` (Railway's form); an injected `SERVICE_URL_<NAME>` pointing at `svc-<id>`; callers a Service declares, as it names its Databases (decision 173); admitting siblings on the declared port only; keeping the ingress as the one way in | until now a Service that another Service calls had to be public, so an internal API was open to the internet and protected only by its own authentication, and `svc-<id>` cannot be written into a deploy script: the id exists only after the create and differs per Project. The Service's name is a DNS label, unique per Project and never renamed, so it is known beforehand and the same in staging and production, and it is what Docker Compose and Azure Container Apps (`http://<app-name>`) give; Render and Railway are flat inside a workspace or project too, on any port. `.internal` needs CoreDNS to know the asking pod's Project, or pod hostnames under a headless Service, which answers with pod addresses; an injected variable must roll every sibling when a Service is created or deleted. Costs: the reserved names; these calls are not metered as `egress_gb` nor limited or logged by the ingress (only the pod's bandwidth limit, decision 122, applies), as on Render and Azure; a compromised Service or Job reaches every sibling, on any port its pod listens on by pod address. Tested on a branch cluster (2026-12-01, `pr-255`): under gVisor a Service's pod reached `http://api:80` on the same node and in the other Site, a pod of another Project could neither resolve the name nor connect to its full name, and a Service row named `garage-web` got no Kubernetes Service of that name |
| 234 | Trust rules for CI, built ([ADR-0024](docs/adr/0024-trust-rules-for-ci.md); settles decision 145). An Account token is created with an expiry and a secret, or with trust rules and neither: revoking it or replacing its rules stops it; a roll of it and trust rules on a token with a secret are refused (409). Issuers fixed in code: GitHub Actions and GitLab.com, keys fetched from their addresses only. A rule names issuer, repository (lowercased), and optionally branch and environment; up to 10, any one suffices. A GitHub rule stores the owner's numeric id from `api.github.com/users/<owner>` when made and checks `repository_owner_id` on every exchange. `POST /v1/account-tokens/exchange` `{accountTokenId, idToken}`, no other credential: the ID token's audience is `https://<PLATFORM_DOMAIN>`; the answer is an `oup_tok_` secret stored hashed with `valid_until` 15 minutes on, so revocation, role, grants and source ranges apply unchanged; each exchange deletes the token's run-out secrets. `oup` exchanges when `OUP_ACCOUNT_TOKEN_ID` is set (ID token from `OUP_ID_TOKEN` or GitHub Actions); the deploy action's `token-id` exchanges before every `oup` call with `curl`; `oup token create --github/--gitlab`, `oup token trust`, the dashboard's list shows the rules | rules on any token, which keeps its secret and expiry; an installation setting for more issuers, or any issuer URL an owner enters (AWS, GCP); matching names only, without the owner id; a JWT signed by the control plane as the credential | no secret in CI to leak and no yearly break, as npm's and PyPI's trusted publishing; no customer-chosen URL fetched and typed rules that cannot match too much; the owner id stops a re-registered name, as on PyPI; the short-lived secret reuses the one token check there is, so a revoke stops a running job at once. Cost: self-managed GitLab and other CI keep tokens with secrets; a call to GitHub when a rule is made; GitLab rules match the path only; a row per CI run |
| 235 | After a whole cluster is lost, customers' Postgres servers are created again under their ids from their backups (settles Open question 43). `postgres_servers.archive_cluster_id` names the cluster whose folder in the backup bucket holds the server's archive: the cleanup pass sets it to its own cluster id (`BACKUP_PREFIX`, decision 149) once the server's Cluster has a ready instance, and the operators' rows carry it (`server.archiveClusterId`). A server whose row names another cluster than the operator's own is rendered with a recovery bootstrap from a read-only ObjectStore `db-<id>-origin` on that cluster's folder, to the end of its archive, under the archive name of its current major (decision 220); its own ObjectStore archives into this cluster's folder. A ready instance ends it: the row then names this cluster and the Cluster is rendered like any other, as a finished restore is (decision 108). Not for a development server, which has no archive and starts empty. Narrows decision 51, which said a restore never goes into its source's id: it still does not within a cluster, and here the source's folder is another cluster's and only read. `render-database.ts --recover-from-cluster` renders the same by hand | a mark set by a recovery command or by `RECOVER_FROM_CLUSTER` on the control plane (a step to run at the right moment: the operators read rows as soon as the control plane answers, and an unmarked server is created empty); the same setting on the operator (while set, a new server is tried from a folder that does not exist, so it must be removed by hand at the right time); the Databases operator off until each server was rendered and applied by hand, as for the platform's two (minutes of work per server with its Services down); a recovery mode of the control plane that keeps Services stopped (it brings no data back by itself); creating a server without a base backup empty | the drill of 2026-11-29 brought the rows back and the operator made every customer's server empty, with its Service writing into it: the one outcome that must not happen. The fact the recovery needs, where a server's archive lies, is a property of the server, so it is kept on its row and travels with the backup of the rows; a recovery then needs no extra step and cannot be forgotten, and a server created after the recovery is told apart by its row, not by a setting. CloudNativePG, Crunchy's operator and Zalando's all recover by bootstrapping a new cluster from the old one's archive ([CloudNativePG](https://cloudnative-pg.io/documentation/current/recovery/)); none decides by itself which to recover. Ready-instance as the end is the rule restores already use, and the server must archive into an empty folder (Barman refuses another). Run on a cluster on 2026-12-08 with manifests from `render-database.ts`, for one production server: ready after 49 s and 59 s with every archived row, then archiving into the new folder; and on 2026-12-09 the whole path, a cluster deleted and a new one recovered: the operator created a customer's production server again by itself, ready about three minutes after `platform.sh` started, with all its rows, and its development server empty (`docs/runbooks/recover-control-plane.md`). A server whose folder holds no base backup stays not ready instead of coming up empty, so nobody mistakes an empty Database for the customer's: an admin clears the row's cluster to start it empty. Costs: rows from before this column name no cluster until a pass has seen their server ready, so a backup of the rows taken before then recovers those servers empty, as before; writes whose WAL segment was not archived before the loss are gone, up to 5 minutes on a quiet server (CloudNativePG's `archive_timeout`); the `-origin` ObjectStore stays in the namespace after the recovery, until someone removes it; a restore through the API to a time before the loss, or of a server deleted before it, is not possible, since those archives lie in the lost cluster's folder, which nothing deletes either; a server that was itself being restored when the cluster was lost names no cluster and stays in its restore |
| 236 | The HTTP status in a Function's request log line (the cost decision 219 named). The runner's line `"msg":"request"` gains `"status"`, the status the client got: the function's own response's, 502 when it failed and 504 when it timed out before answering. A function that answered and then failed or timed out while sending its body logs the status it sent with that outcome (`request 200 timed out`). The guest's answer passes through a task of its own between wasmtime's response channel and the connection, which reports the status to the request's task; that task writes the line when the instance is done, as before, so there is still one line per request, also when the client went away. The control plane rewrites it as `request <status> <outcome> (<ms> ms, <cpuMs> ms CPU)`; a line without a status (a runner from before, during a rollout) keeps the old text, and of an outcome that goes on for lines (a trap's backtrace) the times follow the first. The refusal for a Function's concurrency reads `… answered 429 (concurrency n)`, as the runner-full one already named its 503 | a second line per request written where the response is handed to the connection (two lines to pair up, and none when the client has gone); replacing the outcome with the status (a 502 would no longer say whether the CPU budget, the memory or a trap was the cause); the status after the times, or as `status=200`; Traefik's access log as the source (the platform's, in Loki, which customer routes do not query, decision 21) | what Cloudflare Workers' and Vercel's function logs and every access log show first, and what a customer looks for when a page answers wrongly: until now a 404 or 500 the function passed on read `request done`. One line keeps `tail` counting and the 20 000-line scan of decision 219 as they are. Costs: one more short task per request; the status is the one handed to the connection, so a response the client never received (it went away) still logs it; a request that is no valid HTTP for the guest (400 before an instance exists) is counted but still has no line |
| 237 | A dev cluster may run smaller Functions runner replicas: `FUNCTION_RUNNER_MEMORY_MB` for `infra/dev-cluster/platform.sh` (MiB, default 2048, at least 1024) is each replica's memory request and limit, and all but 512 MiB of it its pool (`MEMORY_POOL_MB`, decision 227); the script rewrites the manifest's three values when applying it and records the size in the ConfigMap `function-runner/function-runner-settings`, which later runs keep until it is set again, as decision 190 does for monitoring. Production and the Incus dev cluster keep 2 GiB. The install command `infra/dev-cluster-hetzner/up.sh` prints sets 1536 (a pool of 1024 MB) | running less monitoring on branch clusters (`GRAFANA=off PLATFORM_LOGS=off`, decision 190); platform Databases at 256 MB (constants of the SDK shared by the bootstrap, the control plane's seed and the recovery script, and production's control-plane Database has no memory to give); larger compute VMs (two `cpx42`: about €0.31 an hour instead of €0.19, and 20 shared cores where the account already refused 24); requesting less than the limit (the node would not hold the pool, which decision 227 wants held) | since decision 227 a replica requests 2 GiB where it requested 128 Mi, and on three `cpx32` (8 GB, about 7.6 GiB allocatable) the compute nodes are then at 76% and 88% of their memory requested: the second replica, which must be in the other Site, missed by about 0.25 GiB, `platform.sh` timed out at its rollout and the Functions operator after it was never applied (`pr-250`, `pr-263`, two installs on 2026-12-09). 512 MiB less per replica fits, and keeps the monitoring a branch's test may need. The Incus dev cluster's compute VMs (10 GiB, 63% and 66% requested with both replicas) are not affected. Costs: on a branch cluster two requests of 512 MB fill a replica, not three, so decision 227's recorded numbers (3 answers and 9 times 503 of 12) do not reproduce there without `FUNCTION_RUNNER_MEMORY_MB=2048` and room made for it; the default Site's node is then at 97% of its memory requested (about 0.2 GiB free) and the other compute node at 83%, little for a test's own Services, which need `GRAFANA=off` or `PLATFORM_LOGS=off` as well; a `sed` over the manifest that fails when its three lines change form. Run on a branch cluster (2026-12-13, `pr-264`, three `cpx32`): the printed install command ended with exit 0 and all 67 pods running, a replica in each compute Site with 1536Mi and a pool of 1024, and a second `platform.sh` without the setting kept the recorded size |
| 238 | Security updates merge and are released without a person. Dependabot opens them for GitHub Actions, cargo and npm (npm: security updates only), and `.github/workflows/security-updates.yml` runs `scripts/security-updates/run.mjs` on `main` every hour. It merges, through the queue (decision 184), an update that GitHub links to an alert or that is in the group `security`, when every commit is Dependabot's own and verified, every check passed and every version change stays inside a caret range (so 0.3 to 0.4 does not); anything else, majors above all, stays open for a maintainer. When a merged npm update is of a runtime dependency of the CLI or the SDK, it releases that package: a version on `main` that has no tag yet is tagged as it is, otherwise a pull request raises the patch version first and the tag follows its merge; the SDK goes first when the CLI needs a version npm does not have. It acts as a GitHub App whose key is in the GitHub Environment `security-updates`, which only `main` may use. Changes decision 80: the Environment `npm-release` has no required reviewers any more, for releases by hand too, and the App is in the bypass list of the tag rulesets. Images are built on every push to `main` as before; clusters are still updated by hand | auto-merging majors too (what the tests miss reaches customers); keeping the approval (a fix waits while the maintainer is away); images only; a workflow on the pull request's event (`pull_request_target` next to a key that can write to `main`); the workflow's own `GITHUB_TOKEN` (cannot read alerts, and what it merges or tags starts no workflow); personal access tokens (one per owner, they expire, and act as a person) | a known hole is closed within hours, not when someone looks. Costs: a compromised patch release of a dependency that passes CI reaches `main` and, for a runtime dependency, npm, unseen; whoever can change a workflow on `main` can publish; a release ships everything on `main`, so unreleased features go out with it; GitHub turns a schedule off after 60 days without activity in the repository |
| 239 | A Service takes an optional `command` and `args`, as a Job does (decision 95), instead of its image's entrypoint and command: `oup service deploy … -- <command>`, `--no-command` for the image's again; the dashboard shows them. With that, a Cloudflare Worker reaches a Database through Hyperdrive and a Cloudflare Tunnel the customer runs: the official `cloudflare/cloudflared` image as a Service without a port that names the Database, logging in with the Postgres role of an Account token granted that Database. Documented in a guide, not a feature of its own. Run end to end on 2026-12-30 on a three-Site Hetzner dev cluster: writes, transactions and prepared statements from a Worker; Hyperdrive's connections to PgBouncer on TLS 1.3, refused with its default certificate check; 100 requests, 50 at once, and the loss of one `cloudflared` replica without a failed request; the Worker locked out about 4 s after its token was deleted | the guide alone, with an image of the customer's own that sets the command; a managed connection that runs `cloudflared` for the customer; a public Postgres endpoint (Open question 13) | the official image prints its version and exits without a command, and every ready-made image that needs arguments has the same problem; Render's Docker Command and Fly's `--entrypoint` override it too; nothing new faces the internet (ADR-0005), and Cloudflare recommends the tunnel for private databases. Costs: the customer pays for and updates the `cloudflared` Service; Cloudflare cannot verify PgBouncer's certificate, whose CA is the Cluster's own and is not handed out, so that check is off inside the tunnel; the role ends with the token, at most 365 days unless rolled; Hyperdrive shares PgBouncer's 100 client connections per pod with the Project's Services |
| 240 | (KumoMTA is replaced by a sender of our own: decision 248.) Mail is a product ([ADR-0025](docs/adr/0025-mail.md)): a Project sends e-mail from its verified Mail domains through the API, and we deliver it ourselves with KumoMTA on addresses of our own. This reverses `docs/scope.md`, which excluded transactional mail. KumoMTA only delivers; Mail domains, the send API, the Suppression list, Delivery events, quotas and metering are the control plane's. Sending only: receiving mail and templates are not offered. Our own e-mails move to it once it is live, replacing decision 66. Designed, not built | not offering it (until now); relaying through Amazon SES or Scaleway TEM behind our API; Postal; Hyvor Relay | the maintainer wants one platform and one bill for an app's mail, with nobody else seeing it. A relay would be a subprocessor for every customer's mail and something a self-hosted installation must buy; Postal and Hyvor Relay bring tenants and an API of their own beside the control plane's. Costs: deliverability is our work for good (warm-up, blocklists, complaints, an abuse desk), which strains "operable by one person"; outbound port 25 must be opened at both compute Sites' providers |
| 241 | (The keys are the platform's, shared by all Mail domains, since decision 253.) A Mail domain is verified by its DKIM records: two CNAMEs at the customer's domain to keys the control plane holds and publishes under `dkim.oupmail.net`, so keys rotate without the customer. A CNAME for a bounce subdomain to `bounce.oupmail.net` is optional and aligns SPF; without it the envelope sender is at our bounce host. DMARC is checked and recommended, not required. The control plane signs, so private keys never reach KumoMTA | a TXT record for ownership plus DKIM keys as TXT at the customer's domain; requiring the bounce subdomain; KumoMTA signing | what SES's Easy DKIM and custom MAIL FROM do: one set of records proves ownership and carries the keys; a key the customer pasted could not be rotated. Costs: the control plane writes DNS records in a zone of ours as Mail domains come and go (how, on bunny.net and for a self-hosted installation: Open question 52) |
| 242 | Mail is sent through the HTTP API only: `POST …/mail/messages`, by a Member, an Account token, or a Service or Job with a grant on the Mail domain and its pod's token (`@openupstream/sdk/mail`), as with Keys (decision 168). At most 50 recipients and 10 MB a Message | SMTP submission as well (Open question 50) | an API is the focus; SMTP means a new public port in every Site, a server to secure and raw MIME to parse, about double the first build. Costs: apps that only speak SMTP cannot use it yet |
| 243 | Two sending pools. A new Account sends from the probation pool under a daily quota and moves to the main pool after a clean history; an Account over a bounce or complaint threshold is paused. One address per pool to start with: the main pool's in the default Home site, the probation pool's in the other compute Site; while a Site is down both pools send from the other's address | one shared pool; a dedicated address per customer (Open question 51); four addresses, each pool in both Sites | mailbox providers and blocklists judge the IP as well as the domain (Google: any sender on a shared IP affects all of them), so an abuser must not share an address with proven customers; two addresses warm faster on early volume than four. Costs: during an outage of the main pool's Site proven customers send from the weaker address; the thresholds are starting values |
| 244 | Mail costs €0.25 net per 1,000 recipients the API accepts (bounced ones included, suppressed or refused ones not), and a Message's bytes times its recipients are billed as the Project's Egress. No free allowance of its own: decision 209's month under €1 covers about 4,000 recipients for an Account that uses nothing else | undercutting SES ($0.10); plans with included volume; a free 1,000 or 3,000 a month; a price per GB of attachments | Scaleway TEM, the one EU provider billing per use, asks the same, and plan-based EU providers four times it or more; a free allowance saves a customer under a euro and draws spammers, and a payment method before the first Mail domain is the best filter. Costs: no "free tier" to advertise |
| 245 | The mail hosts live under a domain of their own, `oupmail.net` (registered 2026-12-31): the addresses' reverse DNS and greeting names, the bounce host, the DKIM keys' names, `abuse@` and `postmaster@`. A self-hosted installation names its own | `openupstream.app`; `openupstream.com` | domain blocklists list a provider's own domain too. `openupstream.app` carries customers' sites, so one phishing page could take the mail hosts with it, and `openupstream.com` carries the console and our own mail, which a customer's mail must not be able to harm. Amazon (`amazonses.com`), Postmark (`mtasv.net`), SendGrid and Mailgun do the same. Costs: one more zone, and a new domain is distrusted for its first weeks |
| 246 | DNS hosting in version 1, served by bunny.net ([ADR-0026](docs/adr/0026-dns-hosting.md); reverses "DNS" under "Deliberately not offered" in `docs/scope.md`). A Project may have DNS zones whose records are created and shown only in the dashboard, `oup` and the API; the control plane's Database holds the desired state, an operator makes a DNS provider behind an interface match it (bunny.net first, optional for an installation), and every record shows whether it is applied, waiting or refused. A zone is published after the TXT proof of decision 85 and delegated to nameserver names of our own that resolve to bunny.net's nameservers; a domain with nowhere to put a TXT record is proven by delegating it to nameserver names of the zone's own. A platform record answers a name, the apex included, with the compute Sites' health-checked A and AAAA records (through the ingress name: decision 252). Full zones (A, AAAA, CNAME, MX, TXT, CAA, SRV, NS, zone-file import and export) with DNSSEC. Customer zones are in our existing bunny.net account, written with a scoped key. The hosted service's nameserver names are `ns1.oupdns.net` and `ns2.oupdns.eu`. No price, but a payment method before the first zone (decision 65); 10 zones per Account and 1,000 records per zone, raised by the installation's admins. Decided 2026-12-31, not built yet (Build order 21) | leaving apex domains to the customer's DNS provider; fixed addresses for apex A records behind two fronts or anycast; nameservers of our own (PowerDNS); Cloudflare as the DNS provider (own nameserver names only on its Business or Enterprise plan, no health checks on plain records, a US company in control of customers' zones); bunny.net as the only store; bunny.net's nameserver names; a separate bunny.net account; a flattened CNAME to the ingress name (chosen since, decision 252); no DNSSEC at first; both nameserver names in one domain; a price per zone as AWS Route 53 has; free without a payment method; 50 or 3 zones per Account | apex domains are common and their record follows a failed Site only in a zone we answer for; bunny.net already health-checks our ingress, hosts 500 zones free and brings the anycast network we would otherwise run. Costs: our failure or bunny.net's then reaches a customer's e-mail too; the nameserver names' two domains become critical; DNS hosting earns nothing by itself; the scoped key reaches our own zones and customer zones count against the account's 500 |
| 247 | (Replaced by decision 248: no KumoMTA, so no handover. Kept as what the spike found.) The control plane hands a signed Message to KumoMTA by SMTP inside the cluster, not through KumoMTA's HTTP injection (settles the first part of Open question 52). The Account and its pool travel in a header that KumoMTA takes off. KumoMTA has a listener that only the control plane's pods reach and that relays; the one on port 25 of the mail addresses takes bounces and complaint reports and relays nothing. Found in the spike of 2026-12-31 (KumoMTA 2026.12.14; Build order 20, step 1) | HTTP injection with KumoMTA signing (tested: it verifies) | KumoMTA's HTTP API is a message generator: it expands templates per recipient and then parses and rebuilds each message (a base64 body left as quoted-printable, `To` rewritten, headers reordered), unconditionally in its source, so a signature made before it fails. We send one finished Message as the customer gave it and generate nothing, and signing in KumoMTA would put every Mail domain's private key on the nodes that face the internet on port 25 (against decision 241). SMTP delivered the same message byte for byte. Costs: an SMTP client in the control plane; KumoMTA's batching of recipients over HTTP is not used; with templating on, `{{` in a customer's text would be expanded, which this avoids altogether |
| 248 | (The sender is on the pod network, not the node's, since decision 257.) Mail is delivered by a sender of our own, not by KumoMTA ([ADR-0027](docs/adr/0027-mail-delivery-engine.md); replaces that part of decision 240, and decision 247; settles Open question 54). The control plane signs a Message and queues it in its Database; `operators/src/mail-sender`, one per compute Site on a mail node, leases deliveries from the internal API, delivers by SMTP from its Site's address and reports the outcome. It reaches no Database and no DKIM key. Libraries for the SMTP client, the SMTP server and parsing (nodemailer, smtp-server, mailparser); the queue and its rules are ours | KumoMTA (run in a spike: it works, and brings limits tuned per provider, bounce handling, MTA-STS and DANE); Haraka (read, not run: it lacks limits per destination without Redis, fairness between Accounts and bounce parsing); the sender reading the queue from Postgres itself | Mail is transactional, one finished Message per call at modest volume, where tuning per provider is hardly used; KumoMTA's HTTP injection is a message generator that rewrites messages, and it is a second system with state and Lua of its own. Ours keeps a Message's state and the keys in the control plane, in the language and Database we run, and the internal API keeps the nodes with port 25 open away from the Database. Costs: the most code to write and test, the lessons mail servers already carry are ours to learn, little room for an Account of large volume, a delivery can in rare cases be sent twice, and Message bodies sit in the control plane's Database, sealed with the Project's data key, until delivered. The boundary (a queue in, outcomes out) is kept so that KumoMTA can take the delivery if an Account ever needs it |
| 249 | The sender's rules. Deliveries are leased in turns per Account. A destination is the registrable domain of the recipient domain's first MX host; per destination and sender at most 2 connections, 5 messages a second and 20 messages a connection. A 4xx, a timeout or a failed connection is retried after 1, 5, 10, 20, 40 minutes, 1, 2, 4 hours and then every 4 hours, for 72 hours; a destination that defers at connection or sender level gets no new connection for a minute, doubling up to 30. Mail servers at non-public addresses are refused. IPv4 only; STARTTLS where offered, certificates not verified | one queue in order of arrival; limits per recipient domain; limits tuned per provider (KumoMTA's shaping data); a first retry after 5 minutes | turns keep one Account's 10,000 notifications from delaying another's sign-in code; the provider, not the domain, is who limits us, and most domains are hosted at a few; a code that was deferred should not wait 5 minutes for its second try. Costs: starting values from general practice, since the providers publish no limits; no MTA-STS or DANE (Open question 52) |
| 250 | Outcomes. A 5xx is one of three kinds of bounce, by its enhanced status code or else its text: the address does not exist or is disabled (suppressed), the mailbox is full or the message too large (not suppressed), refused for content or our reputation (not suppressed, a platform alert). What comes back to port 25 is read by the sender: bounce notices (RFC 3464) addressed to a delivery's envelope sender, which carries the delivery's id and a MAC of the control plane's, and complaint reports (RFC 5965) to `fbl@`, matched to the Message by a header of ours and to the recipient by the address the report names. The sender relays nothing and sends no mail in answer; the customer gets events, never a bounce message | suppressing on every 5xx; KumoMTA's classifier rules; envelope senders without a MAC | suppressing an address because a provider refused our address or the message's content would silence good recipients for a fault of ours; without the MAC anyone could put a customer's recipients on its Suppression list by forging bounce notices. Costs: bounce texts without codes are matched by a short list of our own that will miss some, which then count as the second kind; a complaint report that hides the recipient of a Message with several suppresses nobody and only counts against the Account |
| 251 | The send limit: an Account out of probation sends to at most 10,000 recipients in any 24 hours, more for an Account that asks, after a look at its history; over it the API answers 429. Mail is for transactional mail | 50,000, as Amazon SES gives a new production account; 2,000; no limit | it keeps Mail to codes and notifications, which is what the sender is built for, and limits what one Account can do to an address's reputation in a day. Costs: a larger customer has to ask, and we have to answer |
| 252 | At bunny.net a platform record is a CNAME to the ingress name, flattened at the apex, instead of monitored A and AAAA records in each zone ([ADR-0026](docs/adr/0026-dns-hosting.md), "Checks"; the ADR named this as what a successful check changes). Checked 2026-12-31 on throwaway zones: a flattened apex dropped a failed address 18 s after the name it points at | monitored A and AAAA records per compute Site in every zone | a Site's address changes in one place, no customer zone is rewritten and none adds health checks. Costs: a flattened answer follows a failed Site a little later; below the apex a name with a platform record can have no other records |
| 253 | Mail signs with DKIM keys of the platform's, shared by all Mail domains, not a key per Mail domain (changes that part of decision 241; settles that part of Open question 52). Two selectors, `oup1` and `oup2` (named after the platform, since a provider's `s1` and `s2` may already be at the customer's domain), each a 2048-bit RSA key whose public half is one wildcard TXT record, `*.oup1.dkim.oupmail.net` and `*.oup2.dkim.oupmail.net`, set once by hand. A Mail domain's CNAMEs point to `<mail domain id>.<selector>.dkim.oupmail.net`, a name of its own that the wildcard answers. The control plane signs with one selector's key; a rotation replaces the other's record, waits and switches. The private keys are wrapped by the key-encryption key. Nothing is written to DNS when a Mail domain comes or goes. Later: a Mail domain in a zone we host (decision 246) gets its records written by the control plane, with a key of its own (Open question 53) | a key per Mail domain as two TXT records in our zone, written through bunny.net's API (what Amazon SES does in its own zone); a small authoritative DNS server of ours for `dkim.oupmail.net`; Mail only for domains whose zone we host | the control plane must open every key to sign, so a key per domain does not protect against its takeover, only against one key leaking by accident. Writing records at runtime would add a bunny.net API key that can replace any customer's public key, a dependency on that API when a domain is added, and bunny.net's 5,000 records a zone (2,500 Mail domains); a DNS server of ours is a public service that must stay up for mail to verify. Mailchimp publishes one key for all its customers the same way (`dkim2.mcsv.net`). A self-hosted installation sets two records once. Costs: one leaked key lets its holder sign as every Mail domain until we rotate, by hand; a removed Mail domain's CNAMEs still resolve to a valid key, which only we can sign with and no longer do; no key of its own for a customer whose DNS is elsewhere. A name per Mail domain is kept so that a record of its own can later override the wildcard without the customer changing anything |
| 254 | A DNS zone may be a whole domain or a subdomain, and published zones never lie below one another (settles that part of Open question 53, since bunny.net answers only from the upper one). When a Project proves `example.com` and has the published zone `app.example.com`, its records move into the new zone in the same transaction and the old zone goes; what `example.com` had at or below `app`, the NS records that delegated it included, is dropped. With `example.com` published, a zone below it is refused with a pointer to it. Between Projects, of one Account or two, the second zone to be proven is refused. Refused too: a move that would exceed the record limit, or lie below a name whose NS records lead elsewhere. DNS messages are read and written with the library `dns-packet`, zone files with a parser of ours that refuses the whole file, naming every bad line. The proof by delegation asks the parent zone's nameservers over TCP, at public addresses only, and counts only a referral (the authority section), since a zone of the domain itself could claim any nameservers; a name that is a CNAME is no parent zone, since its target's owner would answer. 2026-12-31 | only whole domains as zones (a customer who may not or does not want to move their whole domain could bring none, and telling the two apart needs the Public Suffix List); refusing the upper zone while the lower exists (the customer would have to copy records by hand, with a gap in the answers); asking a resolver for the delegation (it asks the domain's own nameservers, which know nothing before the zone is published); a zone-file library; a DNS wire-format parser of ours | customers start with a subdomain and bring the rest later, and should not need to know what a zone is. Costs: a domain owner whose subdomain another Account has published here must have that zone deleted first, by its Account or by us; a signed subdomain will need its DS record removed before it moves (Build order 21, step 5) |
| 255 | A Mail domain's records are looked up again and again: every 5 minutes for three days after it is added or lost, then every 6 hours; hourly once verified, every 10 minutes while a verified one's DKIM records are missing. After 72 hours without them it is unverified. A failed lookup changes nothing. Claims reserve nothing: any Project may add a domain another has verified, and the claim its CNAMEs name takes it over at once. At most 20 Mail domains a Project; an Account with a Hold adds none. (254 is DNS hosting's.) | a check only when asked; unverifying at the first miss; refusing a domain that is verified elsewhere, as for custom domains (decision 85) | the customer should not have to come back and press a button, and 72 hours is what SES gives; a resolver outage or a zone moved to another provider must not stop an app's mail. The CNAMEs carry the claim's own id, so DNS already says whose the domain is, and a domain that was sold or moved to another Account needs no support case. Costs: a domain whose records went away can be sent from for up to 72 hours more |
| 256 | How the DNS zones reach the provider ([ADR-0026](docs/adr/0026-dns-hosting.md); narrows decision 246, which had the operator remove whatever the Database does not have). The DNS operator (`OPERATOR=dns`, `operators/src/dns`) lists the verified zones from the internal API, compares them with all zones of the bunny.net account and makes records match, extra ones removed. A zone in the account is the installation's when its two nameserver names are the installation's or below them, or while a TXT record of ours marks it as just being created; no other is touched, and a domain that is there already as someone else's zone is refused. A zone is deleted only when the control plane lists it for removal: a verified zone that was deleted, moved into its parent's or released by an admin, until the domain is verified again. A zone of ours that no row knows is logged and keeps answering. One that moved into its parent's goes only once that one is complete. The operator keeps no state: it reports a zone's and its records' states when they differ from what the row says, each record with its version, so that a late report says nothing about a newer change. Records that share a TTL are kept on one by the API: those of one name and type (RFC 2181), and a name's A and AAAA records, which bunny.net keeps on one. 2026-12-31 | deleting every zone with our nameserver names that the Database does not have; marking our zones by a list in the Database or a record in the zone; the control plane calling bunny.net itself; a table of provider ids; refusing a TTL that differs instead of applying it to all | a Database restored to an earlier state, or a listing that is wrong once, would otherwise take customers' domains down, e-mail included. The nameserver names mark a zone with nothing to keep in step and work for a second installation in the same account that has other names. Costs: a zone whose removal was lost has to be deleted by hand, and counts against the account's 500 until then; every pass reads all zones with their records; a name cannot have different TTLs for IPv4 and IPv6 |
| 257 | The mail sender is an ordinary pod, and a rule on its node makes its connections to port 25 leave from the mail address (changes decision 248, which put it on the node's network). The mail address agent, a DaemonSet on the nodes labelled `openupstream.io/mail-pool`, reads the node's labels `mail-address` and `mail-hostname` and the sender pods on it, keeps one nftables table of its own with a source translation that runs before the CNI's, and then writes a file per sender pod with the address and greeting name. A sender without its file leases nothing, so no mail leaves from another address | host networking, as designed; an egress gateway or a CNI that has one (Cilium); a second interface in the pod (Multus) | NetworkPolicies do not apply to pods on the node's network, and the sender is what strangers' mail servers answer and, from step 5 on, what they connect to: it should reach the internal API and port 25, not every port of the node and the cluster. The agent gets the right to change the node's network instead, and talks to nobody but the Kubernetes API. Costs: one more privileged agent (NET_ADMIN on the mail nodes, as the bandwidth agent has on the compute nodes), and a rule that depends on running before the CNI's |
| 258 | How the queue is built. `mail_messages` holds a Message's sealed bytes once, `mail_deliveries` a row per recipient, `mail_senders` when each pool's sender last asked. The sender has three routes of the internal API, for its ServiceAccount only (`MAIL_CALLERS`): lease deliveries, read a leased Message's bytes, report outcomes. A lease counts as an attempt when it is given and sets the next attempt itself, no earlier than its own end. `delivered` and `bounced` are recorded whoever holds the lease by then, a deferral only from the lease that holds it. What the sender gives back untried (its destination busy or refusing us) costs no attempt. The control plane decides when to try again and when to give up; the sender only says what happened. Leasing and reporting take turns through one advisory lock | counting an attempt when its outcome is reported; `SELECT … FOR UPDATE SKIP LOCKED` without the lock; retry times decided by the sender | a Message that kills the sender uses up its attempts instead of being leased first forever; a late "delivered" is still true and must not be sent again; turns per Account need one look at the whole queue. Costs: leasing is serial, which is far above Mail's volume; a crash of the sender delays what it held by five minutes or more |
| 259 | A Domain in a DNS zone of its Project ([ADR-0026](docs/adr/0026-dns-hosting.md); settles that part of open question 53). A platform record is a record of the type `PLATFORM` with a TTL of 60 s; a CNAME to the ingress name becomes one, and a zone file has it as that CNAME. A custom domain whose hostname lies in a verified zone of the same Project gets its platform record when it is added, or when the zone is verified after it, if nothing stands in the way. It is verified without a TXT record once the provider has that record and public DNS delegates the zone to our nameservers and no others; until then the TXT proof works as before. At a name with records, or one that a wildcard's addresses answer for, the Domain is added and they keep answering, until the Account points it here, which replaces the name's A, AAAA and CNAME records only and leaves the wildcard; others, and NS records that hand the name away, must be deleted by the Account first. Deleting the Domain deletes its platform record. A subdomain zone whose own name has a platform record beside other records does not move into its domain's zone until one of them is deleted. CAA records of the zone that keep Let's Encrypt from issuing a Domain's certificate (no `issue` for it, one bound to other methods than HTTP-01 or to an ACME account, an unknown critical tag) are shown at the Domain, in `oup` and in the dashboard, not refused | refusing such CAA records; refusing the Domain while the name has records; replacing them when the Domain is added; verifying as soon as the zone is proven, before it is in use; a certificate requested whether or not the name leads here | adding a Domain must not take a running site down, and a migration can be prepared before traffic moves. A zone proven long ago whose domain has gone elsewhere since must not claim hostnames, and a certificate asked for too early fails and waits an hour. Costs: one more state and action to understand; between the switch and the new certificate, about a minute, the name answers without a valid one, until DNS-01 (open question 53) |
| 260 | DNSSEC of a DNS zone ([ADR-0026](docs/adr/0026-dns-hosting.md); makes "refuses to switch signing off while the parent has the DS record" stricter). The Account switches it on, once the domain is delegated to our nameservers alone. The operator has the provider sign and reports the public key; the control plane makes the DS record of it and shows it with the time from which to enter it, two days after the delegation. Which DS records the zone above has is asked of its nameservers with the delegation, for every verified zone, so one left from an earlier provider shows; a signed zone every minute until its DS record was seen. Signing stops only when ours is gone there and its TTL has passed since a look first found it gone (while the key is not reported yet, any DS record counts as ours); so does moving a signed subdomain into its domain's zone, unless the domain is delegated to us already. A zone that is signed at the provider though nobody asked for it here, after a takeover or a restored Database, stays signed and is shown so | signing every zone by itself; refusing only while the DS record is there, with a warning about caches; the DS record as the provider words it; switching off whatever the Database does not ask for | a DS record that outlives its key makes a domain unreachable for everyone behind a validating resolver, for up to a day, and nothing undoes it, since a new key needs a new DS record. Costs: switching off, and moving a signed subdomain, takes about a day at most registries; a deleted zone's DS record is still the customer's to remove |
| 261 | (Since decision 263 a job deletes a cluster past its hours.) Agents may spend up to €1 a day on Hetzner dev clusters without asking (changes the maintainer's go-ahead per test session). `infra/dev-cluster-hetzner/up.sh` reserves a cluster's planned hours (`HOURS`, 2 by default) at Hetzner's current price before it creates anything and refuses what exceeds the day's budget (`BUDGET_EUR`); `down.sh` replaces the reservation with the started hours. The ledger is one CSV per machine, outside the checkouts. While a cluster is past its reserved hours, no other is created | asking each time, as before; the rule in `AGENTS.md` alone, which nothing enforces and which sessions in parallel would exceed without noticing; the ledger in `.state/`, which is each checkout's own and deleted by `down.sh`; the ledger in the repository, which is public and would need a commit per test | a test costs cents and the question held up work. Estimates from list prices are enough at this size. Costs: a forgotten cluster still bills until someone deletes it, since Hetzner Cloud servers do not expire; the block on new ones makes it noticed |
| 262 | How a Message is sent (carries out decision 242). A Service's or Job's pods send to the mail API, a port of the control plane of its own (8086), with a projected token for an audience of its own, `openupstream-mail`, beside the key API's; what they may send from is their grants on Mail domains, read on every call. The limit of 10 MB counts the Message as it is sent, and `from` must be at the Mail domain itself, not below it. An idempotency key answers the first Message for 24 hours and refuses another one under it. The signature also covers headers that are not there, so none can be added on the way. Each control plane replica admits 24 MiB of request bodies at a time, 12 MiB of one Project, and answers 503 above that, with 4 MiB beside it for requests of at most 256 KiB; its memory limit goes from 256 to 512 MiB. Until promotion exists every Account sends from the probation pool | the key API's port and token for both; pods calling the public API; no admission, with a larger memory limit | the audience is all that keeps a leaked token of one product from being used for the other, as our pods present it directly, where AWS and Google exchange it for credentials first; a 10 MB Message takes about ten times its size on the way (two at once and those waiting took a replica to about 340 MB), and customers' containers send as many as they like. Costs: one more port, egress rule and token; under many large Messages at once callers have to try again, which the SDK does |
| 263 | A Hetzner dev cluster past its reserved hours (decision 261) is deleted automatically: a launchd job on the maintainer's Mac runs `infra/dev-cluster-hetzner/reaper.sh` every 10 minutes, which runs `down.sh` for each open entry of the ledger 15 minutes after its hours ended. It runs a copy of the scripts outside the checkouts, with the `hcloud` context pinned at the install | a scheduled GitHub Actions workflow, which runs while the Mac sleeps but needs the Hetzner token and the bunny.net key as secrets of a public repository; a background process started by `up.sh`, which a restart ends; servers that delete themselves, which would need the token on each; only blocking new clusters, as before | a forgotten cluster was the one way left to exceed the budget, by about €4.80 a day. Costs: a test whose hours nobody extends loses its cluster; nothing is deleted while the Mac sleeps; the copy is updated by hand |
| 264 | How customers meet DNS hosting ([ADR-0026](docs/adr/0026-dns-hosting.md)). The dashboard keeps "Domains", the addresses a Project is served at, and gets a section "DNS" beside it for the domains whose records are kept here; each says in a line what it is for and links to the other. Neither it nor `oup` speaks of zones to the customer. `oup dns record` takes a record as `dig` prints it, name in full, then type, then value as separate words; it goes to the closest domain of the Project, and `--domain` names another. The website documents DNS hosting as part of the product | one section for both; renaming "Domains"; `<domain> <name> <type> <value>` with `@` for the domain itself (Vercel, doctl); the whole record as one quoted argument | a custom domain at another DNS provider stays the usual case, and most of a domain's records have nothing to do with a Project's addresses, so one list would mix two things. A full name can be pasted from `dig`, cannot be mistaken for a name below the domain and needs no `@` |
| 265 | Delivery events, what comes back and the webhook (carries out decision 250). Port 25 of the mail address is led to the sender's pod by a destination translation of the mail address agent's, beside its source translation. A webhook gets every event as Standard Webhooks 1.0.0, called by the control plane itself, which connects only to an address it has checked. A webhook that fails is paused as a whole and tested by one call at a time, at most hourly; events wait up to 72 hours, and one that fails while others are taken is given up after 8 tries. A complaint is matched by the envelope sender it names before our header. A fourth kind of bounce, `expired`, is a delivery nobody took in 72 hours. A Message goes once its events have | `hostPort`, or a listener on the node's network; headers and an envelope of our own; no signature (Postmark); a worker of its own for the calls; retrying every event by itself (Resend: 8 times over 28 hours) and then disabling the webhook | `hostPort` opens port 25 on every address of the node, and NetworkPolicies do not apply on its network. Standard Webhooks has libraries in most languages, and a format cannot change once customers verify it. The control plane already calls registries customers name. A dead receiver would get 8 useless calls for each waiting event, and a disabled one is not noticed. Costs: the guard on webhook addresses is our code alone, in the process that holds the Database connection; a receiver that comes back may wait an hour for the next test; one event it cannot digest can delay the others as long when it was the only one waiting; reports arrive unencrypted (no STARTTLS on port 25); a recipient of a Message can complain in the name of another recipient of it |
| 266 | The pause and the platform alerts of Mail (carries out decisions 243 and 251). An Account is paused at 5% bounces for missing addresses and at least 10 of them, or 0.1% complaints and at least 3, of its last 7 days; a Message counts one complaint. Its queued deliveries wait until an admin lifts the pause or 72 hours have passed. Its owners get an e-mail, an exception to decision 199. Limits and rates are counted per Account and hour, apart from the Projects. A blocklist listing is noticed from recipients' refusals. | The rates alone; only an alert, and pausing by hand; delivering what is queued, or ending it at once; telling the customer only in the API and the dashboard; looking our addresses up on blocklists every hour | By rate alone one complaint among a new Account's 200 recipients (0.5%) would pause it; an alert alone leaves an abuser sending at night. Up to 10,000 queued Messages of a spammer would still leave from our address, and ending them could not be undone for an Account paused by mistake. Mail that stops, such as sign-in codes, is urgent, and Amazon SES and Resend [send an e-mail too](https://resend.com/docs/knowledge-base/account-quotas-and-limits). Spamhaus's free lookups are for non-commercial use. Costs: up to 9 such bounces or 2 complaints pass unnoticed in a week; an innocent Account's queued Messages arrive late or not at all; every pause waits for an admin; we learn of a listing only after Mail was refused; an Account that somebody signs up fake addresses with can be paused for it |
| 267 | The domains of the nameserver names (`oupdns.net`, `oupdns.eu`) are zones at bunny.net, delegated to `kiki.bunny.net` and `coco.bunny.net` ([ADR-0026](docs/adr/0026-dns-hosting.md); `docs/self-hosting.md`, section 5). Each holds the address records of its name and of the wildcard below it, and TXT records that say it sends no e-mail. No glue. The DNS operator leaves both alone, since their nameservers are not the installation's names. | leaving them at the registrar's nameservers (domaindiscount24); delegating them to their own names, with glue | customers' zones are answered by bunny.net anyway, so no second provider has to be up for them to resolve. Its own names need no glue that would have to follow its addresses. Leaving bunny.net means moving these two zones first |
| 268 | Every npm workspace is compiled and checked with TypeScript 7, the native compiler, except `website/`, which stays on 5.9: `astro check` uses the compiler's JavaScript API, which 7 no longer has in that form, and accepts versions below 7 only. `tsconfig.base.json` names `node` in `types`, since 7 loads no `@types` package by itself | staying on 5.9 everywhere until Astro supports 7; TypeScript 7 for the website too, without `astro check` (its pages would go unchecked) | the emitted JavaScript is the same, and checking the control plane takes 0.2 s instead of 1.7 s. Costs: two compiler versions in the lockfile, and a further `@types` package with globals has to be named in `types`. The website follows once `@astrojs/check` accepts 7 |
| 269 | madAuth 0.7.17 (from 0.7.9), with what it adds left off: users changing their e-mail address, impersonation and enterprise connections. `WEBHOOK_EVENTS` stays as it is, so the first is not offered, nobody gets the role `impersonate`, and no connection is added. A newer madAuth upgrades its tables when it starts and an older one then refuses them, so its Database is dumped before such an update | offering the address change now; staying on 0.7.9 | an address decides who may sign up and which invitation is whose (decisions 86 and 142), and the control plane does not look at who is behind an impersonated session, so each needs its own decision first. Replicas of both versions serve the same users during the rollout, tried with sessions, API keys and sign-ups in both directions. Costs: going back means restoring the dump, and what changed in between is lost |
| 270 | How Mail is metered (carries out decision 244). The billed Resource is the Mail domain (kind `mail_domain`): its units are `mail_recipients` and, for the bytes, the `egress_gb` other Resources have. Both are written with the Message when it is accepted and read by the metering pass from there | the Project as the billed Resource, or the Service or Job that sent; a unit of its own for Mail's bytes; counters in Prometheus, as for Functions; counting deliveries once they have ended | an invoice names what the customer set up, and a Member's Message has no Service or Job. The bytes have the price of Egress. Prometheus' `increase` estimates and loses what a restart cuts off, while the rows are exact. A delivery may end 72 hours later, in the next month. Costs: the customer sees per Mail domain, not per Service, what sent; a Mail domain deleted and added again is two on the invoice; a delivery that a pause lets expire is billed all the same |
| 271 | The node setup of decision 117 is `infra/node/setup-nodes.sh`: it takes three SSH targets, checks all of them before it changes any, and sets up the host firewall, SSH, AppArmor, kernel settings, volume group, gVisor, swap and k3s; `infra/dev-cluster-hetzner/up.sh` runs it on its VMs. Admin access is SSH open to the internet with keys only; the Kubernetes API is closed from outside and reached through an SSH tunnel, or opened for addresses in `API_FROM` (changes decision 28, which planned Tailscale). The firewall is an nftables table of our own beside k3s's rules, and takes itself out after two minutes unless a new SSH connection confirms it. The k3s token stays on the nodes | Tailscale for admin access; SSH and the API from the admin's address only, as Hetzner's firewall does for the dev cluster; ufw; the provider's firewall (IP-Projects sells one as an appliance from €100 a month) | SSH by key needs no further company, account or agent on the nodes, and no list that shuts the admin out when a home address changes. ufw's reload and nftables.service (`flush ruleset`) get in the way of the rules k3s writes; a table of our own does not. Costs: port 22 sees login attempts; `kubectl` needs the tunnel; a hole in OpenSSH is exposed until the server is updated |
| 272 | Production starts on three VPSs at three German providers: netcup in Nuremberg and IP-Projects in Frankfurt as compute Sites (8 vCPU and 16 GB each), Hetzner Cloud in Falkenstein for the third vote, with the neutral Site ids `site-1` to `site-3` ([ADR-0028](docs/adr/0028-first-production-servers.md); changes decisions 1, 24, 33 and 119) | the dedicated servers of ADR-0002 from the start; three VMs at Hetzner Cloud; ids that name the provider | ProjectMatch and the platform request about 6.5 GiB per compute node, and dedicated servers cost about four times as much before any revenue, with no stock in Limburg. One Site per provider stays. Costs: shared CPUs, little room for customers, a later move to larger servers, and a compute Site in the same city as the backups (Open question 55) |

## Open questions

Undecided points that block or shape the design. Each one moves to the
Decisions table once it is settled.

1. **Checks before ordering servers** (decision 272). IP-Projects: a data
   processing agreement (its website shows none) and permission to host
   customers' applications. Hetzner Cloud: whether cx23 is in stock in
   Falkenstein (sold out in December 2026). After ordering: the round-trip
   time between Nuremberg and Frankfurt over a few days, and `steal` on
   the shared CPUs.
2. **Fewer slow failovers, less dependence on bunny.net.** Chrome and
   Firefox switch addresses at once only when a Site refuses connections.
   Can partial failures be made to refuse instead of time out (host
   firewalls that reject rather than drop on 80/443 when Traefik is down)?
   A Site that goes fully dark still waits for the health check and the
   TTL, 2–3 minutes at worst; to measure: whether reloading the page gets
   there sooner (probably not, the cached answer is reused).
   - **Preferred direction, after v1:** a front in front of both Sites
     whose address does not die with a Site: a Hetzner Load Balancer in
     Nuremberg (`nbg1`, not Falkenstein, so one location outage cannot take
     the front and `hetzner-fsn1` together) forwards TCP with PROXY protocol
     to a pair of proxy VMs (HAProxy in TCP mode, TLS passed through), which
     forward to Traefik in both Sites, retrying the other Site when a
     connection fails. Hetzner's Load Balancer only reaches Hetzner servers,
     so the proxy VMs are what reach `ovh-lim`. About €15/month. A Site that
     fails or reboots then costs clients about a second, a dead proxy VM a
     few health checks; certificates and plaintext stay ours. Costs: one
     more component to run, a few ms of extra hop, Traefik must accept PROXY
     protocol from the proxies only (or every client address, the one
     source ranges and madAuth's sessions read, decisions 214 and 224,
     becomes a proxy's), and the "accepts connections but is
     broken" case still needs the proxies to health-check a real path.
   - **Still open with it:** if the front's location fails, clients need DNS
     failover to a second front at another provider, so DNS failover stays,
     only for that rare case. And bunny.net remains the single DNS
     provider; options: a second provider with its own health checks (e.g.
     Gcore, every 10 s only on its top tier, 60 s below) listed alongside bunny.net, or
     an own health watcher outside the Sites writing records to two plain
     DNS providers (the alternative decision 32 turned down).
   - **Considered and set aside:** anycast with an own /24 and ASN (about
     €150/month plus BGP from providers that offer it; as far as we know,
     not yet checked with them, Hetzner, OVHcloud and netcup do not for our
     server types); AWS Global Accelerator
     (anycast, but endpoints only in AWS) and Cloudflare Spectrum (US
     company in the path); a CDN, which terminates TLS for every customer
     domain (decision 34); hardware load balancers (own hardware, a
     non-goal); a provider's managed load balancer alone (each only reaches
     its own provider's servers).
3. **SSE-C for backups.** Does Hetzner Object Storage accept SSE-C keys passed
   to Barman Cloud?
4. **Metering Service-initiated egress.** Needs per-pod accounting (nftables
   counters or Calico flow logs); only worth it if it starts to cost us.
5. **Image pull-through cache per Site**, so a registry outage during a Site
   failure does not block restarts, without letting one Project pull
   another's private image.
6. **Retained customer logs** (searchable history) as a later product.
7. **Project deletion grace period**: whether a deleted Project can be
   undone for some days before its Kubernetes objects go. A deleted
   Database's backups are kept for the backup retention window (#60); that
   window's length, in days, is still to be set.
8. **What ProjectMatch needs beyond v1**: ~~an encrypt-only/decrypt-only key
   split like its KMS setup~~ (designed as Keys, decisions 167 to 169,
   [ADR-0012](docs/adr/0012-keys.md)), and alerting to replace its
   CloudWatch alarm.
9. ~~**Member roles.**~~ Settled by decisions 138 to 141
   ([ADR-0006](docs/adr/0006-invitations-roles-account-tokens.md)):
   `owner` and `developer` for the whole Account, grants on single
   Resources for everyone else, the database access level by role or
   grant. The roles and grants on Databases are built.
10. **In-cluster clients after an API server dies.** In the failover test the
    CloudNativePG operator in the surviving Site got its leader lease only
    64 s after the other Site went dark, and the standby's instance manager
    saw the promotion request 17 s after that: they reach the API through
    the `kubernetes` Service, which still routed to the dead API server.
    This is most of the remaining 88 s. To measure: shorter client
    timeouts, or a node-local API endpoint for system pods.
11. **Pods do not move back after a Site returns.** The replacement of a
    pod from the dark Site stays in the other one, so both CloudNativePG
    operator replicas ended up in one Site. A descheduler
    (`RemovePodsViolatingTopologySpreadConstraint`) or a runbook step.
12. ~~**Is `images/postgres` needed?**~~ Settled by decision 220: no.
    Postgres runs CloudNativePG's `standard` image of each major, which
    ships pgvector, and `images/postgres` is gone.
13. **Database access from outside the cluster.** Decision 126's `oup pg
    proxy` reaches a Database from a Member's own machine (run on the dev
    cluster, [ADR-0005](docs/adr/0005-database-access-from-outside.md)).
    Its tunnels are not metered: Traefik counts an upgraded connection
    with 0 bytes, so their traffic needs another source (the forwarder
    logs each tunnel's bytes). Untried: tunnels open for hours, and
    whether CloudNativePG resets `app`'s password after a Member at
    `owner` changed it. Removing a Member drops their roles with
    `ensure: absent` and ends the tunnels where they had `owner`
    (decision 143, run on the dev cluster); a Database restored from a
    backup brings the source's roles along unmanaged, a removed Member's
    included, since the restored copy has no role rows. Two sessions held
    open through tunnels on the dev cluster ended together about an hour
    after they opened; why was not looked into. A deleted Database's role Secrets stay until its Project goes. Still open beyond it:
    clients that cannot run `oup`, such as a hosted BI tool (Cloudflare
    Workers can, through a tunnel of the customer's, decision 239), need a public
    endpoint (Traefik TCP routing with TLS SNI, Postgres 17 direct SSL, its
    certificates); session features (`LISTEN`, advisory locks) reach only
    the `owner` level, which goes past the Pooler; and who pays for the forwarder pod and whether
    a Hold removes it.
14. ~~**Mail for madAuth.**~~ Settled by decision 66: Amazon SES.
15. **madAuth's keys.** With `MADAUTH_KEY_SERVICE=local` the signing key is
    a Kubernetes Secret and in the process's memory; madAuth's alternative,
    AWS KMS, means an AWS dependency. And until the first admin exists,
    madAuth logs a setup token, which Loki collects and keeps 14 days.
16. **Sign-up for those who run openupstream themselves.** The hosted
    service lets anyone sign up and requires a payment method (decision 65),
    closed for now behind a waitlist (decision 86). Without a billing
    service nothing is held (decision 78), so a self-hosted installation
    needs no payment method. Sign-up can be closed with an allow-list of
    addresses and domains (`SIGNUP=closed`, `SIGNUP_ALLOW`, decision 86).
    An invited address may sign up while sign-up is closed (decision 142,
    built), so a closed installation grows by invitation. Still open: whether a self-hosted installation needs
    anything beyond that, such as a first owner set by the operator.
17. **The bunny.net API key in the cluster.** cert-manager's DNS-01 webhook
    needs it, and bunny.net has one key per account with full access (no
    DNS-only key, checked 2026-10-18): whoever reads the Secret
    `cert-manager/bunny-api` controls all our DNS. Options: a separate
    bunny.net account that holds only the zones cert-manager writes to, or
    delegating `_acme-challenge` to such a zone. Read in bunny.net's
    documentation on 2026-12-31, not tried: API keys can now be scoped to
    products, permissions, chosen resources and source addresses, which
    DNS hosting's operator will use (decision 246). The API's permission
    list says that reading and changing zones can be limited to single
    zones, creating them cannot: a key for cert-manager's zones alone would
    settle this. To do: create it and try it with the webhook.
18. **Billing rules with Mollie and lexoffice** (in the billing service,
    decision 77).
    - ~~How the billing service reads usage events~~: settled by decision
      114, `GET /internal/v1/accounts/{id}/usage?month=`.
    - ~~Small amounts~~: settled by decision 209, a month under €1.00
      net is not charged.
    - Mollie's maximum per recurring payment against an unusually large
      month.
    - How failed and reversed payments are retried and reminded, and after
      how many days an Account is suspended.
    - Which lexoffice tax types cover EU business customers (reverse charge)
      and EU consumers (OSS).
19. **Bucket access for Services and Jobs.** A Service that uses a Bucket
    gets its endpoint and key only by the Account copying them into Secrets
    (`spa-api` does, decision 100), while Databases are bound without a
    step (decision 97). Options: the same automatic binding
    (`BUCKET_<NAME>_…` for every Bucket of the Project, read from Garage by
    the control plane), an explicit binding per Service, or keeping the
    copy. A binding would put Bucket secrets into the Service's own
    Secret (decision 170) or a Secret of their own, which the control
    plane must keep in step when a Bucket's key is replaced.
20. ~~**Customer pods reach the nodes' own ports.**~~ Settled by decision
    105: the egress policies leave the nodes' addresses out but for 80 and
    443.
21. ~~**Capacity beyond storage.**~~ Settled with decision 111: the API
    also checks memory before accepting a size, and a volume grow that
    fails anyway fires `DatabaseVolumeResizeFailed`.
23. ~~**What an idle Service reserves and what it pays.**~~ Settled by
    decisions 192, 193 and 195
    ([ADR-0016](docs/adr/0016-services-burst-cpu-and-overcommit-memory.md),
    which keeps the options and the dev-cluster measurements): Services
    and Jobs reserve their configured CPU and burst to twice it (since
    decision 198 to once, twice or four times it, as they choose), CPU is
    billed as configured, so an idle Service pays for what it holds, and
    Services' memory requests are to follow measured use, with encrypted
    swap.

24. ~~**How the website and the waitlist share `openupstream.com`.**~~
    Settled by decision 132: the website has the host, the waitlist its
    page `/waitlist`, and the Bucket a Project of its own. Since decision
    215 the waitlist's form is a page of the website.
25. ~~**`aws s3 rm` is refused.**~~ Settled by decision 134: Traefik
    dropped the signed `Content-Length: 0`; nginx in the Garage pods puts
    it back. rclone and s3cmd are not tried. Seen on the way: `aws s3 mv`
    of an object large enough for a multipart copy fails, since Garage
    does not implement `GetObjectTagging`.
26. **Making the Incus dev cluster reachable from the internet** (decision
    137). Needed for Mollie's payment webhooks (ProjectMatch, and the
    billing service, decision 74) and for custom domains' certificates;
    not needed for anything else. Options: an IPv6 address of its own per
    compute VM with ports 80 and 443 opened in the router (both ingress
    Sites, health checks possible; `dns.sh` writes no AAAA records yet,
    and clients without IPv6 cannot reach it); a port forward of the
    router's IPv4 address to one compute VM (every client, but one ingress
    and DynDNS for a changing address; impossible on DS-Lite).
27. **Access across Accounts.** A person can be a Member of several
    Accounts, so once invitations are built one Account can
    invite another's people with a grant (decisions 139, 142). Not decided: a grant to another Account's
    Account token, so one company's tool reaches another's Database
    without a token handed over by hand (AWS does this with cross-account
    roles). Through the API, `oup pg proxy` and the S3 endpoints this
    needs no network connection between the Accounts; a Service of one
    Account reaching another's Database inside the cluster would need an
    exception to `project-isolation` (decision 89). Open as well: an
    identity bound to a customer's own Service instead of a secret, which
    Open question 19 asks for Buckets.
28. **Instances per Database.** A Database runs a primary and one standby
    in another compute Site, however many compute Sites there are
    (decision 150). A second standby would keep a standby after a
    failover, while CloudNativePG rebuilds one, and allow synchronous
    replication to one of two standbys (no lost writes, no writes blocked
    by one standby down). The standby answers reads through the read URL
    since decision 157; more read capacity, or reads in the Home site,
    would take further instances, which the rule of one instance per Site
    does not allow today. Open:
    an `instances` field per Database (1 up to the number of compute
    Sites, default 2, billed per instance, changeable later, as
    DigitalOcean's standby nodes or Aiven's plans), what one instance
    without failover costs, and whether synchronous replication is offered.
29. ~~**Metering and billing Functions**~~: settled by decision 211,
    requests and CPU time, memory included, wall time at most 60 s.
30. ~~**Admission per Function.**~~ Settled by decision 227: a
    `concurrency` per Function (default 10, at most 100, per Site),
    answered 429 beyond it, and a memory pool per runner replica as the
    platform's guard, answered 503; the runner stays fixed at two
    replicas of 2 GiB, revisited with traffic numbers.
31. **Automating node maintenance.** `docs/runbooks/node-maintenance.md`
    is done by hand for now. Rancher's
    [system-upgrade-controller](https://github.com/rancher/system-upgrade-controller)
    upgrades k3s one node at a time (cordon, drain, upgrade, uncordon), and
    [kured](https://kured.dev/docs/) reboots nodes after operating system
    updates, one at a time; neither takes a node out of DNS, restarts
    single-replica Services first or switches primaries back. Open: whether
    to adopt them once the runbook has run a few times. Step 2 is a
    script since decision 231: `dns.sh` leaves out a node named in
    `DNS_WITHOUT` and every cordoned one.

32. ~~**A virtual machine per pod for browser and other syscall-heavy
    workloads.**~~ Settled by decision 166
    ([ADR-0011](docs/adr/0011-gvisor-stays-no-vm-per-pod.md)): customer
    containers stay under gVisor alone.

34. **How many call records a Key may have** (decision 169). Since
    decision 232 equal calls within a minute are one row, so a Service
    that calls with one context, or none, writes a row a minute per
    operation and Key version. Still a row per call: calls that each
    carry a context of their own (a user's id, say), 50 to 100 million
    rows a month at the rate limit for one Service and Key, in the
    control plane's Database (about 8 GB for 20 calls a second around
    the clock). Candidates for those: a cap of rows per Key with the
    oldest going first (a taken-over Service could then push the record
    of what it did out), counting without the context above some number
    a day (it could then hide which values it read), a table partitioned
    by day so a day is dropped at once, or a Database of its own for the
    records. The cleanup deletes in batches (200,000 rows a pass).

33. **Billing Keys** (decision 167). Not billed in version 1. Candidates:
    a price per Key and month, as AWS KMS has, or per 10,000 calls; the
    call records already count them (the sum of `calls`, since a record
    stands for the equal calls of a minute, decision 232).

35. **A file that describes a Project** (decision 170). With Secrets and
    Variables named per Service and Job, a deploy takes many flags, and
    ProjectMatch's install is a shell script of `oup` calls. Candidates: a
    file per Project that lists its Services, Jobs, their images,
    Secrets' names and Variables, applied by `oup` (as `fly.toml`,
    `render.yaml` and Compose files do for their platforms), against
    keeping to commands and `--env-file`.

36. ~~**Naming the Databases a Service or Job uses**~~ (decisions 97 and
    170). Designed as decision 173, [ADR-0014](docs/adr/0014-a-container-reaches-the-databases-its-definition-names.md):
    a definition names its Databases, each with a role of its own whose
    rights the customer's SQL gives, and a pre-deploy Job runs that SQL
    before a Service's new version starts. The four things it leaned on
    were tried on the dev cluster (2026-11-29); the ADR has the results.
37. ~~**Who runs SQL as a superuser in a Database**~~ (decision 173).
    Settled (2026-11-29, in ADR-0014): nothing does. New Databases get
    the group roles from the SQL CloudNativePG runs at creation, and the
    one installation's Project is created again. A deleted Service's or
    Job's role is deleted through a function in each Database that takes
    away that role's grants and nothing else. It runs as a role that
    cannot log in; the role the control plane connects as (`oup_admin`)
    can call it and do nothing more. Tried on the dev cluster.
38. **Shorter Service deploys** (decision 177). Measured on the Hetzner
    dev cluster (2026-11-29, `infra/dev-cluster/deploy-times-benchmark.sh`,
    17 deploys of `nginx-unprivileged`): a deploy took 27 to 43 s, and
    the wait for the Services operator's next pass was 12 to 25 s of it,
    18 s on average, more than everything else together (decision 54's
    30 s pass). Next: the readiness probe, 5 to 6 s when the first probe
    comes before the server listens (`periodSeconds: 5`); a worker's 10 s
    before it counts as available (`minReadySeconds`); a second replica
    6 to 7 s more (one new pod at a time, `maxSurge: 1`); the registry
    lookup 1.3 s; a 3 s pre-deploy run 6 to 9 s. Scheduling, the image pull
    of a small image (2.5 s cold) and the container start under gVisor
    (about 1 s) cost little. The wait for the operator is settled by
    decision 178: the Services and Jobs operators are woken by a change.
    The same 17 deploys with it (2026-11-29): the operator's step 0 to
    0.5 s (2 to 3 s after a pre-deploy run, which the pre-deploy pass
    looks at every 3 s), and a deploy 7 to 16 s, a worker 12 to 13 s,
    one with a pre-deploy Job 14 to 17 s. What is left is mostly the
    readiness probe and a worker's 10 s, which decision 181 shortens: a
    startup probe every second, a worker's wait 5 s. The same 17 deploys
    with both (2026-11-29): Ready 0 to 2 s after the container started
    (the kubelet runs the readiness probe as soon as the startup probe
    passes), a deploy 4.5 to 9.4 s, a worker 7.8 to 8.8 s, one with a
    pre-deploy Job 11.5 to 14.2 s. `maxSurge` of the replica count is
    settled by decision 230: a second replica starts with the first.
    Measured on a Hetzner dev cluster (2026-12-01) with the Deployment
    the Services operator plans, applied by hand, three rollouts of
    `nginx-unprivileged` each: two replicas 2.0 to 2.9 s (3.8 to 4.1 s
    with `maxSurge: 1`), four replicas 2.8 to 3.0 s (8.2 to 8.8 s), the
    new pods created in the same second, half of them in each Site.
    Still open: the pre-deploy run itself (5 to 8 s for a 3 s command).

39. **Writes the control plane's Database loses in a failover or a
    restore.** Replication and archiving are asynchronous (decision 4), so
    the last seconds can be lost. For most rows that means doing something
    again. For a Key it does not: a Key created or rotated and used to
    encrypt in those seconds leaves ciphertexts nothing can read.
    Candidates: commit a new Key version synchronously to the standby
    before the call answers (create and rotate get slower and fail while
    the standby is away); let a new version encrypt only once it is
    archived; accept and document it.

40. **A second place for the platform Project's backups.** All backups are
    in one bucket in one Hetzner project (decision 27, which set archiving
    to two stores aside). Losing that account together with the cluster
    loses every Key. Candidates: a daily copy of the platform Project's
    folder to another provider, which still holds only ciphertext; a
    second archive target for those two Databases alone.

41. ~~**Making sure the key-encryption key is saved.**~~ Built as
    decision 180 (2026-11-29): a task in the dashboard for the
    installation's admins, not a step of the install. Still open: a second
    holder, and a recovery never tried on a cluster
    (`docs/runbooks/recover-control-plane.md`).

42. ~~**A private address per Service**~~ (decision 182). Settled by
    decision 233: `http://<service name>:<port>` inside the Project. Until
    then Services of one Project reached each other only through a public
    hostname and Traefik, though `project-isolation` and `service-egress`
    already let their pods connect within the namespace, and each Service
    with a port had a Kubernetes Service `svc-<id>` only. Candidates were: a
    name per Service inside its Project (`http://<service>`, as Compose,
    Render's private network and Railway's `<service>.railway.internal`
    give), against keeping one way in, through the ingress, which meters
    and limits every request.

43. ~~**Customers' Databases after a whole cluster is lost.**~~ Settled
    by decision 235: a server's row names the cluster whose folder holds
    its archive, and the Databases operator creates a server whose row
    names another cluster again from that folder, under its id. Still
    open with it: a restore through the API to a time before the loss, or
    of a server deleted before it, whose archives lie in the lost
    cluster's folder; and Buckets, which have no backup.

44. ~~**Setting up a Database in a running Postgres server**~~ Settled
    by decision 189 (ADR-0015 section 3a): the superuser's part
    (the owner's ADMIN on its groups, the cleanup function) is put into
    `template1` at a new server's bootstrap as functions, and the control
    plane calls `oup.setup()` as `oup_admin` in each new Database; the
    rest is CloudNativePG's `Database` resource and managed roles. Tried
    on CloudNativePG 1.31.0-rc1 on a throwaway k3s (2026-11-29): a second
    Database added to a running server, ten reconcile passes and a restore
    kept the grants and the separation; a restore must name a Database
    of the source in its `recovery` bootstrap, or CloudNativePG adds an
    `app` database and role.
45. ~~**Protecting pods without a CPU request** (decision 192).~~
    Settled by decision 194: Traefik and the Databases' PgBouncers request
    a little CPU, so a busy Service no longer leaves them the lowest
    weight on the node.

46. ~~**A memory price for Postgres** (decisions 151, 195 and 198).~~
    Settled by decision 200: a Postgres server's memory and storage are
    units of their own, with a development tier priced apart (decision
    201).

47. ~~**WAL on small Postgres servers**~~ Settled by decision 210:
    `wal_keep_size` scaled to the storage, a cap on what a slot holds,
    none kept on a development server; the alert for failing archiving
    was there already (`DatabaseWalNotArchived`). The question, from
    decision 207: CloudNativePG's
    default `wal_keep_size` of 512 MB keeps at least that much WAL on
    every server, whatever its data: projectmatch-test's server held 577
    MB of WAL for 20 MB of Databases (2026-12-01), a quarter of a 2 GB
    server before any data, and storage growth (decision 111) counts it.
    `max_slot_wal_keep_size` is unlimited, so a standby that falls behind,
    or archiving that fails, lets the WAL fill the volume. Candidates:
    `wal_keep_size` scaled to the server's storage (or 0, relying on the
    standby's replication slot and the archive), a cap on what a slot may
    hold, an alert when archiving fails.

48. **MySQL/MariaDB and persistent volumes for Services** as later
    products, either or both. Apps built on MySQL or on a writable disk,
    such as WordPress (MySQL or MariaDB only; uploads, plugins and themes
    written into `wp-content`), do not run well today: only Postgres is
    offered, and a Service's 2 GiB of scratch disk is lost on every
    deploy, restart and move to the other Site. Until then: a static
    export to a Bucket, or MySQL at another provider with the uploads in
    a Bucket.
    - **Managed MySQL/MariaDB**, managed as Postgres is: a standby in the
      other compute Site, failover, backups with point-in-time recovery.
      Candidates: mariadb-operator, Oracle's MySQL Operator (InnoDB
      Cluster), Percona's operators. Costs: a second database engine to
      run, upgrade, back up, meter, bill and document.
    - **Persistent volumes for Services**: a disk that survives restarts
      and deploys, billed per GB. Costs: a volume lives in one Site
      (TopoLVM, as the Databases' volumes, decision 109), so a Service
      with one can neither move to the other Site when its own fails nor
      run replicas in both, unless the volume is replicated across
      providers (Longhorn, DRBD); and a deploy that starts the new pod
      before stopping the old one (decision 146) needs a volume both can
      mount at once, or the Service must stop first (decision 161).

49. **A builder on the platform** (decision 229). Deploying from a Git
    repository now needs the customer's CI and a registry of theirs, and a
    private image a token for pulls. What Render, Railway, Heroku and
    Koyeb do instead: a GitHub App, builds on their machines (BuildKit, or
    buildpacks, Nixpacks or Railpack for a repository without a
    Dockerfile) and a registry of theirs. Costs here: running customers'
    builds on shared nodes under gVisor (rootless BuildKit), a registry on
    Garage with access per Project, garbage collection and a price per GB,
    a GitHub App and its tokens, build minutes billed. Smaller steps first,
    each possible on its own: buildpacks or Railpack in the action for a
    repository without a Dockerfile; the action in a repository of its own
    for the GitHub Marketplace; a GitLab CI component; the commit a Service runs shown
    on the dashboard, from the image's `org.opencontainers.image.revision`
    label.
50. **SMTP submission for Mail** (decision 242). Apps that only speak
    SMTP (WordPress, many frameworks' default mailers) cannot send
    through the API. An endpoint on 587 with credentials per Project
    would take them unchanged. Costs: a public TCP port through the
    ingress in every Site, an SMTP server to run and secure, raw MIME to
    parse and check. An option for later; the API is the focus.

51. **A dedicated address per sender** (decision 243), as SES sells for
    $24.95 a month: full isolation from other customers, for a flat
    monthly price of about €20. It only suits large senders: the address
    must be warmed up, and a small sender delivers worse on its own than
    on a busy shared one.
    Addresses of our own instead of the providers' (a /24 bought or
    leased, announced by whoever hosts the mail nodes) would keep their
    reputation when a mail node moves to another provider. Costs: several
    thousand euros and an AS number or a sponsoring registry, and by
    third-party accounts Hetzner's ordinary servers take only Hetzner's
    addresses, so the mail nodes would move to a host that announces
    foreign blocks, or sit behind a tunnel from one. Not needed for two
    addresses.

52. **What Mail's design leaves open** (how the DKIM keys are published
    is settled by decision 253; that bunny.net answers a wildcard TXT
    record below a CNAME's target as expected is checked when the zone
    is set up): whether outbound port
    25 is open on the compute Sites' servers at Hetzner and OVH or needs
    a request; MTA-STS and DANE, by which a recipient's domain demands
    verified TLS, which the sender does not check (decision 249); IPv6;
    whether to look our addresses up on blocklists, which would tell us
    of a listing before Mail is refused, but Spamhaus's free lookups are
    [for non-commercial use](https://www.spamhaus.org/blocklists/dnsbl-fair-use-policy/)
    and its price for us is not known (decision 266).
    The probation quota, the promotion rule, the pause thresholds and
    the sender's limits per destination are starting values until real
    traffic sets them.

53. **DNS hosting: what decision 246 left open**
    ([ADR-0026](docs/adr/0026-dns-hosting.md)). Settled 2026-12-31 and
    part of decision 246 now: the nameserver names (`ns1.oupdns.net` and
    `ns2.oupdns.eu`), no price with a payment method needed, and 10 zones
    per Account with 1,000 records each. Checked on
    throwaway zones the same day (the ADR's "Checks"): shared and per-zone
    nameserver names, DNSSEC with them, flattening, probes and rate limits
    (decision 252). Settled with decision 254: one zone below another;
    with decision 259: a Domain added at a name that has records; with
    decision 260: when signing may stop.
    Open: a zone reached through a real
    delegation and validated through its DS record, once DNS hosting is
    switched on; whether a flattened apex follows the
    health checks for AAAA records too (tried 2026-12-31 without a result:
    the ADR's "Checks"). Later:
    a second DNS provider behind the same nameserver names (open question
    2), DNS-01 for Domains in a hosted zone (below), and writing a Mail domain's DKIM and bounce records (decision
    241) into a hosted zone by itself, with a DKIM key of the domain's
    own (decision 253).
    - DNS-01 would allow wildcard Domains, which a hostname cannot be
      today, and close the gap of decision 259: with the zone delegated
      and the old records still answering, the certificate could be there
      before the Account points the name here. Needed first:
      - DNS hosting's operator must leave `_acme-challenge` TXT records
        that it did not write: it deletes every record the Database does
        not have, so it would remove a challenge before it is looked up.
        Or the challenges go through the Database, or by CNAME to a zone
        of ours.
      - cert-manager's bunny.net key must not reach further than it has
        to (open question 17): written directly, the challenges need
        write access to every customer's zone.
      - A certificate must be requested before the name points here,
        while today a Domain's Certificate comes with its first Route
        once it is verified.

54. ~~**What delivers Mail: KumoMTA or a sender of our own**~~ Settled
    by decision 248 ([ADR-0027](docs/adr/0027-mail-delivery-engine.md)):
    a sender of our own. 53 was taken by a pull request open at the
    time.

55. **Backups away from the compute Sites** (decision 272). The backup
    bucket is in Hetzner's Nuremberg location, where no Database ran until
    a compute Site came there. Falkenstein is the better place, but the
    endpoint is a constant of the Databases operator
    (`BACKUP_ENDPOINT` in `operators/src/databases/manifests.ts`), so it
    must become a setting first, before production is installed: moving a
    Database's backups later means a new archive for each. Also open is
    whether one bucket stays shared with the dev clusters.

## Build order

0. Data model for Accounts and Projects, the routing table schema and the
   Secrets store. Everything hangs off them. Usage events are emitted from
   step 1 on. Done: `sdk/src/model.ts`, `control-plane/migrations`,
   `control-plane/src/secrets`.
1. Postgres: CloudNativePG, PgBouncer, backups to Hetzner Object Storage, a
   tested failover (a whole Site down) and a tested restore. Done on the dev
   cluster (2026-10-17): the manifests for a Database
   (`operators/src/databases`), one reconcile pass with the backup
   credentials Secret per Project namespace, the failover test, failback and
   a point-in-time restore from NBG1; the control plane's internal API and
   the Databases operator running in the cluster on it, both from GHCR
   images; creating and deleting Projects and Databases through the
   public API, with the cleanup; madAuth with sign-up, API keys and
   Accounts created through the API (2026-10-17). Storage that grows by
   itself (decision 111), tested on the dev cluster (2026-11-15) with
   Prometheus and the alerts installed: a 1 GB Database filled to 93% was
   raised to 2 GB within one pass; one with auto-grow off and one at its
   maximum stayed and fired `DatabaseVolumeFull`; a create larger than a
   node's free memory was refused with 507. The run found that a volume
   that filled up faster than a pass stops Postgres and CloudNativePG
   never grows its PVCs (fixed: the pass does); with that, a full
   Database resized through the API was back in a minute, one whose
   maximum was raised in five (Kubernetes' crash-loop back-off). A grow
   TopoLVM could not carry out fired `DatabaseVolumeResizeFailed`, which
   first used a PVC condition metric kube-state-metrics does not have
   (fixed: it compares the sizes). TopoLVM and resizing (decisions 109 and 110),
   tested on the dev cluster (2026-11-15): every Database instance got a
   logical volume of its size in its node's volume group, the third Site
   none; `oup pg resize` grew 2 to 5 to 8 GB online without restarting
   Postgres and refused shrinking; a memory resize paused writes through
   PgBouncer once for 11 s and kept the primary in its Home site; a size
   beyond the free space was refused with 507. The run found three things,
   fixed: the API accepted sizes TopoLVM had no room for, said `ready`
   before every volume had grown, and a memory resize took 4 minutes with
   a 16 s pause under CloudNativePG's and PgBouncer's defaults. Done
   since: restore through the API and the `oup pg` commands (decision 108).
   Tested on the dev cluster (2026-11-10) with `oup pg`: a restore to a
   time between two rows held only the first, one to the latest point both
   (once their WAL was archived), one of the deleted source by its id
   both; a time before the first base backup, less than 5 minutes ago or
   after the deletion was refused with the earliest or latest time. Each
   restore was ready in 1 to 1.5 minutes and archived into its own folder.
   The run found that a restored Database could not fail over once the
   source's ObjectStore was gone (fixed: the recovery bootstrap is dropped
   once the restore has finished); with the fix, two restored Databases
   failed over within 10 s without it; `oup login`
   (2026-10-31, #87), tested on the dev cluster with madAuth 0.7.0: the
   code approved through madAuth's API, the tokens stored with mode 600,
   a refresh that rotated the refresh token, a logout that ended it, and
   `OUP_API_KEY`. `oup pg proxy` (decision 126) on the Hetzner dev
   cluster (2026-11-17): the forwarder under gVisor, ForwardAuth before
   the upgrade, `owner` acting as `app` on the primary with migrations'
   advisory locks working, `read` through the Pooler, a tunnel idle for
   5½ minutes, the default role kept through CloudNativePG's reconciles,
   tunnels back 6 s after the forwarder's pod went. Public hostnames for
   madAuth and the API come with step 2, together with SES and the
   payment-method gate that open sign-up needs.
2. Object storage and static sites: Garage, routing table, Traefik,
   cert-manager. With Traefik come the public hostnames of the API and
   madAuth, and so open sign-up: this step also brings the sidecar's SES
   sender (#66) and the payment-method gate, a Mollie customer and mandate
   per Account checked before the first Resource (#65, #74, #75). Done on
   the dev cluster (2026-10-19): Traefik, cert-manager with DNS-01 on
   bunny.net, health-checked DNS for both Sites, the API and madAuth on
   public HTTPS hostnames, SES; Holds with their internal API routes, the
   open half of the gate (2026-10-20, #78); the private billing service
   with the Mollie mandate, the other half (2026-10-20, #75–77): a card
   first payment in Mollie's test mode, its webhook, the mandate lifting
   the Hold `payment-method` and the €0.01 refunded. Garage and Buckets
   (2026-10-20, #81–83): Garage on all three Sites, Buckets created and
   deleted through the API with a key of their own, reached at
   `https://<bucket>.s3.dev.openupstream.app`. Static sites at Projects'
   default hostnames (2026-10-31, #84): the routing table with Routes to
   Buckets, SPA fallback, the Routes operator. Custom domains (2026-10-31,
   #85): claim, TXT proof, a certificate of their own through HTTP-01,
   issued within 30 s of the first Route and served in both compute Sites;
   deleting the Domain removed its Certificate and Secret in the next pass.
   Closed sign-up and the waitlist on `openupstream.com` (a host of its
   own since decision 123) until the gate
   before the first invoice is passed (#86): the control plane's page and
   the sidecar's switch. On the dev cluster (2026-10-31): other addresses
   refused with the waitlist message, an allowed `@domain` signed up, the
   page behind madAuth's routes, its e-mail sent through SES, confirm and
   remove through the public route, form posts limited to 5 a minute per
   IP; `SIGNUP=open` and a restart removed the page and opened sign-up.
   `oup site deploy` with its cache headers (2026-10-31, #88): a second
   deploy uploaded nothing, a new build only its changed files with the
   index last and deleted the old bundle, and the served headers matched.
   Done since: the approval page
   for `oup login` at madAuth's `loginUrl`, which the dashboard has
   (decision 116, `?madauth_device=` in `dashboard/src/lib/session.ts`;
   run locally 2026-11-15 against madAuth 0.7.0 and the
   control plane: sign-up with the code from the e-mail, the session
   cookie accepted by the API from the dashboard's origin, an Account,
   Projects created and deleted), served on a cluster by its own
   nginx image (decision 123; on the single-node dev cluster 2026-11-15:
   the page at the platform domain with madAuth and the API beside it; on
   the Hetzner dev cluster the same day with `SIGNUP=closed`: a dashboard
   replica in each compute Site, the waitlist at
   `waitlist.dev.openupstream.com` with its own record and certificate, its
   confirmation link on that host, a refused sign-up pointing there, and
   `down.sh` removing the record), and reaches the API under `/api` of its own
   host (decision 120; on the Hetzner dev cluster 2026-11-15: the route
   with the prefix stripped on both compute nodes, the cookie accepted
   only with `Sec-Fetch-Site: same-origin`, `oup` with an API key). Left:
   the production DNS zones.
3. Containers, Service mode. Done on the dev cluster (2026-10-31): the
   NetworkPolicy `project-isolation` in every Project namespace (#89),
   gVisor on the compute nodes and the RuntimeClass `gvisor` (#90),
   Secrets through the API, written into each Project's namespace by the
   control plane (#91), Services through the API pinned to the digest of
   their tag (#92), run by the Services operator and served through Routes
   (#93). Tested: `traefik/whoami:v1.10` from Docker Hub created through the
   API, pinned to `sha256:1699d99c…`, running under `runsc` and answering
   at the Project's default hostname through Traefik in the other Site,
   with its name from a Secret; a new Secret value rolled it, two replicas
   ran one per Site, a redeploy kept the digest, deleting it while routed
   was refused and afterwards both operators removed its objects. A pod in
   another namespace reached none of the Project's pods, madAuth or the
   internal API; a Service's pod reached its own namespace, DNS and the
   internet, not the control plane, Garage's admin API or the metadata
   endpoint. The test found that the operators' Kubernetes client had
   dropped every NetworkPolicy's peers (fixed, see "Operators"). `oup link`,
   `oup service` and `oup secret` (#94), tested on the dev cluster
   (2026-11-01): a deploy created the Service and waited until it ran, a
   change of replicas was `deploying` until the operator had applied it,
   the same deploy again only resolved the tag, a piped Secret value lost
   its trailing line break and rolled both replicas; a private image on
   GHCR was refused without credentials and pulled by digest with
   `--registry-user` and the token on stdin (kubelet matched the
   repository key). Left: Docker Hub's credential key form is untested,
   for lack of a private Docker Hub image. The log stream (decision 103):
   the API, `oup service logs` and `oup job logs`. Tested against a local
   k3s 1.33 (2026-11-09): two replicas merged with their Site, a
   crash-looping one's last run from its previous log, its restarted
   container picked up while following, and a client that went away
   closing every Kubernetes read. The test found that aborting a read
   crashed the process (the Kubernetes client pipes the body without an
   error handler; fixed in `src/kube.ts`) and that the kubelet answers 200
   with a sentence of its own for a log it cannot read (dropped: it has no
   timestamp). Run on the dev cluster (k3s 1.36, gVisor, 2026-11-09)
   with the `worker` demo app, as the control plane's ServiceAccount:
   `oup service logs -f` on two replicas followed an `enqueue` run's tasks
   from both, and through a rollout picked up the two new pods as they
   started and the old ones' last lines on SIGTERM; the API gave each
   entry its pod's Site (one per compute Site). `oup job logs` showed the
   newest run whole, `-f` on a finished run ended at once (1.4 s), and
   `--tail 0` sent nothing. A worker without a Database showed its
   `DATABASE_URL is not set` from both crash-looping pods (k3s 1.36 keeps
   such a container `terminated` during the back-off, so it is the
   current log). No `Forbidden` or other error in the control plane's
   log; `kubectl auth can-i` confirmed it may list pods, read their logs
   and read a node, not list nodes. The disk and bandwidth limits
   (decisions 121 and 122), tested on the single-node dev cluster
   (2026-11-15, k3s 1.36) with gVisor pods made by hand with a Service's
   annotations and limits, and the bandwidth agent as its DaemonSet from
   the built image with `UPLINK_MBIT=100`: a pod that wrote 2.4 GB was
   evicted within seconds, and its QoS class stayed Guaranteed; a new
   pod's burst was 3.75 MB a moment after it started, and it then held
   296 Mbit/s each way from the first second (2.1 Gbit/s for two seconds
   with the CNI's burst); two pods downloading from the internet were cut
   to 39 Mbit/s each with the uplink at 79.8 Mbit/s, one alone to 79; the
   limits were back at 300 a second after the downloads ended, and at
   once when the DaemonSet was deleted during a cut. Left: the limits on
   a Service deployed through the API, the cut in the sending direction
   (the same code), and more than one node.
4. Containers, Cron job and One-off job modes. Done: Jobs API (#95,
   ADR-0003), the Jobs operator and runs, `oup job` (#96). Tested on the
   dev cluster (2026-11-01) with `oup job`: a Cron job every minute in
   `Europe/Berlin` became `ready` once the operator applied it and ran on
   schedule under `runsc` with a Secret in its environment; changing its
   schedule and switching it off were `deploying` until applied. A One-off
   job got its args and an added variable; a failing run made `oup job run`
   exit 1, and a run over its timeout failed with `DeadlineExceeded`.
   Stopping a run ended a waiting `oup job run` at once. A run reached the
   internet, not the cluster's Service network, the control plane or the
   metadata endpoint. Deleting a Job removed its CronJob and its runs, the
   last one also `job-egress`; neither the control plane nor the operator
   logged `Forbidden`. The test found that a run read as `pending` for a
   moment while its pod was stopped at the deadline (fixed: the outcome
   counts from `FailureTarget` and `SuccessCriteriaMet`).
5. Demo apps run end to end on the platform (#30), including `notes`
   staying writable while a whole Site is switched off. Code done: `notes`
   (decision 99) and `spa-api` (decision 100), the latter tested locally
   against Garage 2.4.1 behind a stand-in for its two Routes: files
   stored, listed, downloaded and deleted, a missing file a 404, and a 503
   at once with the process still healthy while Garage was stopped; and
   `worker` (decision 102), tested locally with its image against Postgres
   17: two replicas did 60 tasks of an `enqueue` run between them (28 and
   32), which then exited 0, `cleanup` deleted the done tasks, a worker
   kept retrying while the database was stopped, and SIGTERM let it finish
   its task and exit 0. Run on the dev cluster (2026-11-09), each app in a
   Project of its own, deployed with `oup` and served at its default
   hostname: `notes` with two replicas wrote and listed notes through the
   form and the API; `spa-api` served its site with SPA fallback and
   stored, listed, downloaded (`attachment`, CSP `sandbox`) and deleted
   files; `worker` did 100 tasks of an `enqueue` run with both replicas
   (70 and 30, the one in the Database primary's Site faster) and
   `cleanup -- 0` deleted the 200 done ones; Umami 3.4.1 unmodified from
   GHCR, with `APP_SECRET` as a Secret and 768 MB, applied its migrations
   through the Pooler, served its pages and stored an event sent to
   `/api/send`. Site failover: a note written every 0.5 s through the
   other Site's ingress while `hetzner-fsn1`, with the notes primary,
   was switched off: 401 notes acknowledged and all 401 stored, writes
   back after 87 s (41 s of timeouts until the node was NotReady, then
   44 s of 503 until the promotion), DNS left with the other Site; Umami,
   `spa-api`'s site and a worker run kept working, and the Site's
   Databases rejoined as standbys when it came back. The run found two
   bugs, both fixed: the Services operator refused the whole list of
   Services once a worker without a port existed, and customer pods
   could not reach their own node's ingress (decision 104). It also found
   Open question 20.

6. Database resizes without failed writes (decision 152). Step 1 done on
   the dev cluster (2026-11-28, CloudNativePG 1.31.0-rc1): a grow resizes
   the pods in place, with no failed write and `shared_buffers` kept; the
   run found that the API said `ready` before a pod had its new limit
   (fixed: it compares the limit each instance reports) and that 1.31
   keeps the callers' `read` and `write` roles out of new Databases
   (decision 154). Open: pin 1.31.0 once it is released and run a grow
   again; an upgrade of a cluster from 1.30 (`operators.sh` before
   `platform.sh`); `shared_buffers` catching up with a new image. Done
   since: the alert for a resize a node defers (decision 158). Step 2 done on the dev cluster
   (2026-11-28): the operator's restart guard pauses the Pooler while a
   primary restarts, and a shrink that failed 26 writes and dropped the
   connection now makes clients wait 16 s and fails none; the run found
   that CloudNativePG salts the `app` password anew on every restart,
   which broke PgBouncer's next login (decision 156: the password is the
   control plane's now). Open: Databases from before and the platform's
   own keep CloudNativePG's password; the guard pausing a failback
   switchover by itself; an in-place restart of Postgres for a changed
   parameter, not tried; dropping our own `app` password again once CloudNativePG's issue 11676 is fixed in a release we run.
7. Read scaling (decision 157). Done on the dev cluster (2026-11-28): every
   Database has a read URL on its standby; the run found that PgBouncer
   queued reads for two minutes without a standby and kept reading from a
   standby that had been promoted, both limited to 30 s now. Open: the
   round trip between the real Sites; further read replicas and reads in
   the Home site (Open question 28).
8. Functions (decision 159, [ADR-0010](docs/adr/0010-functions.md)). Step 1
   done locally (2026-11-28): the runner, with its limits, egress check,
   reload and log capture, and `examples/functions/site-router`; its tests
   run in CI (`function-runner/test.sh`). Step 2 done locally
   (2026-11-28): the image (`function-runner/Dockerfile`, distroless,
   uid 65532) and `infra/function-runner/function-runner.yaml`, which
   `platform.sh` applies: a Deployment of two replicas in two compute Sites
   under gVisor with a read-only root filesystem, ready only once a
   configuration has loaded, and a SIGTERM that lets every open
   connection finish its response in flight; its configuration created
   empty once and left to the operator; NetworkPolicies admitting only
   Traefik and letting it reach DNS, Garage's website endpoint, Traefik's
   pods and the internet without the private ranges. Tested on k3s 1.36 in
   Docker with runc in place of gVisor and stand-ins for Traefik, Garage
   and a Project's Service: a Function served through its Garage origin,
   the Service and other namespaces refused by the policies, a changed
   ConfigMap picked up after 47 s (the kubelet's sync), a deleted pod gone
   in 6 s. Not yet run under gVisor or on a dev cluster. Step 3 done
   locally (2026-12-01): the Function in the control plane (decision 216):
   components uploaded by their bytes and kept per Project by digest in
   the control plane's Database, `…/functions` with limits within the
   runner's maxima, origins kept by foreign key, Secrets and Variables
   named per Function, a Route targeting a Function, website access for
   origin Buckets, `GET /internal/v1/functions` for the operator and the
   components port 8085 for the runner; tested against Postgres in the
   control plane's tests, not yet on a cluster. Step 4 done locally
   (2026-12-01, decision 217): the runner fetches components by digest from
   the control plane and checks them; its configuration is a Secret,
   which the Functions operator writes with each Function's Secrets and
   Variables, origins and the nodes' addresses, and the NetworkPolicies
   for the nodes and for origin Services; the Routes operator serves
   Routes to Functions; tested by the operators' unit tests and
   `function-runner/test.sh`. Step 5 done locally
   (2026-12-01, decision 218): metering. The runner counts each Function's
   requests and CPU ms on its metrics port, which Prometheus scrapes; the
   metering pass writes `function_requests`, `function_cpu_ms` and the
   Function's `egress_gb` by the hour, and the Project's usage shows each
   Function's last hour (`oup usage`); tested by `function-runner/test.sh`
   and the control plane's tests. Step 6 done (2026-12-01): what a
   customer uses. The log stream (decision 219), `oup function deploy`,
   `list`, `show`, `delete`, `logs` and `oup route add --function`, the
   SDK's methods (on npm since SDK 0.23.0 and `oup` 0.17.0), the
   dashboard's Functions section and Routes to
   Functions, and the website's product page and guide. Steps 3 to 6 ran
   end to end on a Hetzner dev cluster (2026-12-01): a Route to the
   site-router example in front of a Bucket was served from both Sites, a
   client's `x-oup-function` was overwritten, deleting a routed Function
   or an origin Bucket was refused, the runner's counters were scraped and
   the usage showed the last hour, and `oup function deploy` changed only
   what differed and `oup function logs` showed the Function's requests;
   the dashboard was looked at against stand-ins for the API and madAuth
   only. Admission per Function (decision 227) done locally
   (2026-12-01): `concurrency` in the API, SDK, `oup`, the dashboard and
   the runner (429 beyond it), the runner's memory pool (503) and
   `FunctionRunnerFull`; tested by `function-runner/test.sh` and the
   control plane's, operators', `oup`'s and the dashboard's tests. Run
   on a Hetzner dev cluster (`pr-263`, 2026-12-09) with the test guest
   `misbehave`, whose `/sleep` holds a request for 10 s, behind a Route:
   with `--concurrency 2`, 8 requests at once got 2 answers and 6 times
   429 with `Retry-After: 1` and the body naming the limit when one
   replica took them all, and 6 through the other Site's ingress 4
   answers and 2 times 429, two running in each replica; with
   `--memory 512 --concurrency 10`, 12 at once got 3 answers and 9 times
   503 from the one replica (its pool 1536 MB). `oup function logs`
   showed each refusal, `oup_function_refused_total` counted 8 and 9 by
   reason on that replica, and `FunctionRunnerFull` fired for it within
   two minutes. The install had stopped at the runner's rollout: on
   3 × cpx32 its second replica (2 GiB) did not fit beside what the
   default Site's node already requests (76% of its memory), as on
   `pr-250`; Grafana was scaled to 0 for the run (decision 237 makes the
   runner smaller there since). Next:
   ProjectMatch's site on the Incus dev cluster behind `site-router`.
   The HTTP status in a request's log line (decision 236): built
   (2026-12-09), tested by `function-runner/test.sh` and the control
   plane's tests, and seen in the same run: `request 200 done`, a
   passed-on `request 404 done` and `request 502 failed: used up its CPU
   budget…`. The run showed a trap's backtrace pushing the times onto
   the log's last line; they stay on the first now.
9. Updates without downtime (decisions 160–163). PodDisruptionBudgets
   built, and `docs/runbooks/node-maintenance.md` run once on the Incus dev
   cluster (2026-11-28) for one compute node: no API call and no write
   failed during the drain; the run found that a cordon makes
   CloudNativePG switch over without pausing the Pooler (6 s of failed
   writes), so primaries move before the cordon now. Open: a run with the
   update itself (k3s, a reboot); one 504 from the API during the
   rebalancing restarts, not reproduced;
   Postgres major versions in the API and dashboard and the upgrade built
   (decisions 220 and 221); open: the end-of-life notice (decision 162),
   needed before 17's end of life in November 2029.
10. Keys (decisions 167 to 169, [ADR-0012](docs/adr/0012-keys.md)).
    Step 1 built (2026-11-28), tested against Postgres in Docker and run
    on the Incus dev cluster the same day (every `oup key` verb): Keys in
    the control plane (`control-plane/src/keys`:
    rows, versions sealed under the Project's data key, create, rotate,
    delete with the 7 days, restore, the cleanup's erasing) and `oup key`.
    Step 2 built (2026-11-28): grants to Services and Jobs (`key_grants`),
    which the operators' rows carry as `keyAccess`; for those the Services
    and the Jobs operator apply a ServiceAccount and a projected token
    (their ClusterRoles gained `serviceaccounts`), and every Project's
    egress policy allows the control plane's pods on 8084; the key API with
    its TokenReview, remembered a minute, and `oup key grant` and `revoke`.
    Run on the Incus dev cluster (2026-11-28) with two Jobs under gVisor
    calling it with `curl`: one encrypted, the other decrypted with the
    same context; a wrong context got the 400, the wrong direction a 403,
    a ciphertext from before a rotation still decrypted. Found there: a
    pod's connection in its first second is refused, until the network
    policies of the control plane's node know the new pod's address, so a
    caller retries a refused connection (the sdk's client will, step 3).
    Step 3 built (2026-11-28): every call on
    a Key is a row in `key_calls` (`control-plane/src/keys/calls.ts`),
    written before the call is answered, so a call whose record cannot be
    written fails; `GET …/keys/{id}/calls` and `oup key log` read them, and
    the cleanup deletes them after 30 days. A call on a name that is no
    Key of the Project is not recorded. The limits are token buckets in
    each replica's memory (`limit.ts`): 20 calls a second with a burst of
    40 per Service or Job and Key name, 100 a second with a burst of 200
    per Service or Job over all names (so changing the name buys nothing),
    and for callers without a valid
    token 1 a second with a burst of 10 per source address; calls above
    the first are counted and written once a minute as one `rate-limited`
    row per caller, Key and operation. `@openupstream/sdk/keys` is the
    client for a container (`keys().encrypt`, `decrypt`, `decryptText`),
    an entry point of its own because it reads the token file; it tries a
    refused connection again. Run on the Incus dev cluster (2026-11-28):
    `oup key log` listed a Job's `ok`, `forbidden` and `invalid` calls
    with their contexts, and of 400 calls one Node process sent in
    parallel 32 got 429 and appeared as two `rate-limited` rows, one per
    replica. The dashboard lists a Project's Keys with their grants and,
    behind "Calls", the newest 50 calls; it changes nothing, as Keys are
    managed with `oup key`.
    Step 4 built (2026-11-29): the demo app `keys` (`examples/keys`,
    image `example-keys`), a Service that stores passwords encrypted with a
    Key, with the grant `encrypt`, and its Job `reveal` with `decrypt`,
    both through `@openupstream/sdk/keys`; the examples' image now carries
    the built sdk. The guide is `docs/keys` on the website. Run on the
    Incus dev cluster (2026-11-29): the Service stored three passwords,
    got the platform's 403 when it asked to read one back, the Job
    decrypted all three, and `oup key log` listed the seven calls.
11. Secrets and Variables named per Service and Job (decision 170,
    [ADR-0013](docs/adr/0013-a-container-gets-what-its-definition-names.md)).
    Built, but for ProjectMatch's install, which is being narrowed in its repository. Step 1: `secrets` and `variables` on Services
    and Jobs (rows, the migration that names all of a Project's Secrets on
    its existing ones, the API's checks, the sdk), the control plane's
    Kubernetes Secret per Service and Job with its own version, and the
    operators reading it and rendering the variables, with
    `project-secrets` still written beside them. Step 2: `--secret`,
    `--env` and `--env-file` in `oup`, the lists in `oup service show`,
    `oup job show` and `oup secret list`, the dashboard's forms, the docs
    and the demo apps' instructions. Step 3: on the Incus dev cluster,
    update with ProjectMatch installed and check that nothing restarts
    without its values; then narrow ProjectMatch's install in its
    repository, and stop writing `project-secrets` (with the Project-wide
    limit of 512 KiB and the operators' reading of it for rows without
    `secrets`). Checked on the Incus dev cluster (2026-11-29): with
    ProjectMatch installed, the update to step 1 rolled each of its four
    Services once onto a Secret of its own with the same 52 names, and
    nothing restarted without its values. The platform's part of step 3
    built (2026-11-29, #134): `project-secrets` is no longer written, a
    migration queued each Project's for removal, the limit of 512 KiB
    applies to the Secrets one Service or Job names instead of a whole
    Project, a Project holds at most 1000 Secrets, and the operators no
    longer read it. Its deletion on every write, for replicas of the
    release before that wrote it once more during the rollout, went later
    (2026-12-01). Left: ProjectMatch's install.
12. Databases named per Service and Job, with a role of its own (decision
    173, [ADR-0014](docs/adr/0014-a-container-reaches-the-databases-its-definition-names.md)).
    Step 1, built (2026-11-29): the pre-deploy Job, which the maintainer
    put first so that the order of role, SQL and rollout is right from
    the start: `preDeployJobId` on a Service, the control plane's pass
    that runs the Job and records how it went, the Services operator
    leaving a waiting Service as it is, `--pre-deploy` in `oup`. The four
    things the design leaned on were tried on the Incus dev cluster
    (2026-11-29; the ADR has the results): the owner grants the group
    roles once a superuser gave it the right to, and CloudNativePG keeps
    the owner's grants; a role that holds grants cannot be dropped, so it
    is switched off instead; the Poolers accept roles added later; and a
    policy of the Database's own cuts off the pods that do not name it
    without touching replication, the tunnel or the backups. A deleted
    Service's or Job's role is deleted through a cleanup function in the
    Database that only the control plane's role may call, also tried. Of
    step 2, built: a new
    Database's group roles (`oup_connect`, `oup_read`, `oup_write`, which
    its owner may grant) and the Poolers' limit of 40 connections to
    Postgres each, so that a role per Service and Job queues instead of
    using up Postgres's 100; and `databases` on Services and Jobs with a
    role of its own per definition and Database, the URLs from the list,
    the API's checks, the sdk and `oup`'s flags; and the egress policies
    per Database and kind that keep every other container of the
    customer's from a Database's pods; and the cleanup function with the
    deletion of a deleted definition's roles; and the dashboard's forms
    (a Service's and a Job's Databases, a Service's pre-deploy Job).
    Step 2 as planned: `databases` on Services and Jobs (rows, the
    migration that names all of a Project's Databases with `owner`, the
    API's checks, the sdk, `oup`, the dashboard), a role and its Secret
    per definition and Database, the two group roles, the URLs from the
    list and the NetworkPolicy per Database. Step 3: ProjectMatch's
    install narrowed in its repository, the docs and the demo apps. Of
    step 3, built: the docs, and the worker demo as the example of a role
    per container (its `migrate` Job, the Database's owner and the
    worker's pre-deploy Job, grants the worker, `enqueue` and `cleanup`
    each its rights on the table); the notes and keys demos stay on
    `owner`, the start without a grant. Open: ProjectMatch's install.

13. Several Databases in one Postgres server (decision 189,
    [ADR-0015](docs/adr/0015-several-databases-per-postgres-server.md)).
    Of step 1, built (2026-11-29): the `postgres_servers` table, with a
    server per existing Database under its id and name, and the control
    plane reading and writing sizes, Home site, growth, restores, metering
    and the removal of objects on the server (a Database's server is
    deleted with it). Expand first (decision 163): the moved columns
    stayed on `databases` for one release, kept equal by triggers in both
    directions; the contract release dropped them with the triggers
    (`1765900000000_drop-moved-database-columns`). And the per-Database layout
    (ADR-0015 section 3): a new Database's server is created with it
    (`postgres_servers.layout`), the database, owner and groups named
    after the Database's `postgresName` (kept by a restore), the
    superuser's part in `template1` and the first Database's setup run at
    bootstrap; `oup pg proxy` at `owner` acts as the owner the API names.
    Servers from before keep the layout `app`. Tried on CloudNativePG
    1.31.0-rc1 on a throwaway k3s (2026-11-29), then rolled out to the
    Incus dev cluster: a new Database ran in two Sites with its database
    and owner named after it, a Job as its owner created a table and
    granted `oup_write_<name>`, and a Job with a role of its own wrote to
    it. And the servers' API: `GET`, `PATCH` (the resize of a Database,
    now said of its server) and `DELETE` (with every Database on it,
    refused while a definition names one) on `…/postgres-servers`,
    `serverId` on every Database, `oup pg server list|show|resize|delete`,
    and usage metered and shown per server, under the new kind
    `postgres_server` (events from before stay `database`). The
    dashboard's servers followed (2026-11-29, #190, decision 196): one
    card per Postgres server with its Databases as rows. Step 1: Postgres
    servers as rows and resources, the migration that gives each existing Database a server of its own
    under its id, the API (`…/postgres-servers`), `oup pg server`, the sdk
    and the dashboard, and a new server's per-Database layout. Step 2: a
    second Database on a server (`--server`): its `Database` resource,
    managed roles and the call of `oup.setup()` (ADR-0015 section 3a),
    its Poolers and policies. Of step 2, built (2026-11-29), in the
    control plane only, nothing creates such a Database yet:
    `addDatabase` on a server of the per-Database layout, refused on one
    from before and for a Postgres name the server has or had; the
    setup pass that calls `oup.setup()` as `oup_admin` in an added
    Database and records `setup_at`; a Database deleted from a server
    that lives on retires its Postgres name on the server and has its
    Poolers, Secrets and `Database` resource removed by the cleanup; a
    server's `initdb_name`; a Service's or Job's role rows in two
    Databases of one server sharing one password; `oup_admin`'s password
    on the server (`postgres_servers.admin_password`, moved there from the
    founding Database row; a new one was generated, no copy); the rows the operator reads
    carry their server. And in the operators: a server of the
    per-Database layout rendered from its rows together, one Cluster
    bootstrapped with its `initdb_name`, per Database its Poolers
    (PgBouncer's `pg_hba` admits only its database), a CloudNativePG
    `Database` resource (reclaim policy `delete`, `CONNECT` for its
    connect group and `oup_admin` only) and, for one added later, a
    `db-<id>-rw` Service to the server's primary (the tunnel and direct
    connections stay per Database); a Service's role entries merged into
    one per server; an added Database's groups and owner as managed roles;
    the retired names' roles absent but the bootstrap owner's, which
    CloudNativePG sets a password for at every promotion, and only once
    no CloudNativePG `Database` resource names the retired database any
    more (CloudNativePG drops managed roles only at a change of the
    Cluster, and one tried while the database was still there failed and
    was not tried again, seen on the Incus cluster 2026-11-29); the restart
    guard pausing every read-write Pooler a Cluster's annotation names; a
    Database's egress policy opening its server's instances and its own
    Poolers only; an added Database's Poolers metered and shown with its
    server. Tried on CloudNativePG 1.31.0-rc1 on a throwaway k3s
    (2026-11-29): the second database made in the running server, set up,
    granted and written through its Pooler, each Pooler refusing the other
    database, the alias reaching it, and its deletion dropping it and its
    roles. And the API, `oup` and the dashboard: `{name, server}` on `POST
    …/databases` (refused with sizes, for an unknown server, a server from
    before or a Postgres name the server has or had), `oup pg create <name>
    --server <server>`, a form for it and the shared server on each
    Database's card; a Database added to a server reads `provisioning`
    until its setup ran.
    Step 3: restores of servers in place of restores of Databases. Built
    (2026-11-29): `POST …/postgres-servers` with `restoreFrom`, `oup pg
    server restore`, the operator replaying the source server's archive
    for all the copies at once (`server.restoringFrom` on the rows), and a
    Database restore refused for a server that held others. Step 4:
    ProjectMatch and its sign-in service as two Databases on one server.
14. Shared CPU and memory for Services (decisions 192 to 195,
    [ADR-0016](docs/adr/0016-services-burst-cpu-and-overcommit-memory.md)).
    Step 1: Services and Jobs bursting to twice their CPU (decision 192),
    small CPU requests for Traefik and the PgBouncers (decision 194) and
    CPU billed as configured (decision 195). Built; tried on a throwaway
    Hetzner dev cluster (2026-11-29): bursts stop at twice the CPU, gVisor
    shows that many cores (at least 2), the sandbox overhead holds, and
    the first metered hour bills the configured CPU (figures in the ADR).
    Step 2: metering reads Services' and Jobs' memory from the pods'
    limits (the same amounts as long as request equals limit). Built.
    Step 3: encrypted swap on the compute nodes (`infra/swap/setup.sh`,
    run by both dev clusters' `up.sh`), the kubelet's `NoSwap`, the
    swap agent's limits for gVisor pods, the 80% alert. Built. Step 4:
    the sizing pass (`control-plane/src/services/sizing.ts`), in-place
    resizes and the request in the pod template on deploys. Built. Steps
    3 and 4 tried together on the Incus dev cluster (2026-11-29): the pass
    lowered ProjectMatch's four Services (1024 to 264 MiB, 2048 to 401,
    256 to 163 and 142), resized under gVisor with no restart, the memory
    the scheduler counts on the two compute nodes fell from 4,842 and
    6,832 MiB to 4,259 and 4,801, a gVisor pod swapped up to its limit less
    its request, and the alert rule loaded. It turned up two faults, fixed
    by decision 197 (the PgBouncers' rollout hung) and by `NoSwap` in place
    of LimitedSwap (figures in the ADR). A node under real memory pressure
    with a Database on it, tried on the Incus dev cluster (2026-11-30):
    at 84% used with full swap the Database (never swapped) answered
    lookups three times slower for a minute, then normally; past memory
    and swap the node froze, took its etcd member and, with the second
    VM stalled on the same host disk, the cluster's API with it, until
    both VMs were restarted. The kubelet had no memory eviction threshold,
    and deferred in-place raises left pods far above their granted
    request: decision 204 ([ADR-0020](docs/adr/0020-node-memory-under-pressure.md)),
    built and tried on the Incus dev cluster (2026-12-01): a deferred
    raise rolled the Service 5 seconds later; past memory and swap the swap
    agent stopped an overcommitted Service every 20 seconds until the next
    pass raised them, and the node, its etcd member and the Database
    (lookups 221 ms on average against 59) carried on, with no kernel OOM
    kill. Not tried yet: a Site outage with lowered requests. Step 5: a CPU burst per Service and Job, 1×, 2× or 4×, each
    billed as a unit of its own (decision 198). Built; tried on the Incus
    dev cluster (2026-11-30): a Service of 250m with `--cpu-burst 4` ran
    with a limit of 1 core (gVisor showed 2), `--cpu-burst 1` rolled it to
    250m, `oup` refused `3`, the deploy restarted no 2× pod, and the first
    metered hour billed each pod in its own unit (`cpu_hours_4x`,
    `cpu_hours_1x`, ProjectMatch's as `cpu_hours_2x`).
15. Customer alerts (decision 199,
    [ADR-0017](docs/adr/0017-platform-alerts-and-customer-alerts.md)).
    Step 1: which metrics a gVisor pod has. Done on the Incus dev cluster
    (2026-11-30, figures in the ADR): memory only on the pod's cgroup,
    `OOMKilled` reported for a stop at the container's limit, the root
    filesystem counted for eviction but `/tmp` held in memory, and no
    disk metric in Prometheus. Step 2: `owner: platform` on every rule in
    `rules.yaml`, Alertmanager's route of `owner = "customer"` to
    `"null"`, `customer-rules.yaml` with `ServiceOutOfMemory`,
    `ServiceMemoryNearLimit`, `ServiceRestarting` and
    `JobRunOutOfMemory`, and `GET /v1/projects/{id}/alerts`, the SDK's
    `listAlerts` (0.14.0) and `oup alerts` (0.8.0), in one change, so no
    customer alert is silenced before the customer can read it. Built.
    Step 3: the control plane's metric
    `openupstream_postgres_server_storage_growth_blocked`, read from the
    rows on every scrape, `PostgresServerStorageAtMaximum`, and
    `DatabaseVolumeFull` leaving those volumes out. Built. Step 4: the
    CPU agent reads its node's kubelet stats summary (`nodes/stats`)
    every 30 s and serves each pod's disk use; `ServiceDiskNearLimit` and
    `JobRunDiskNearLimit` against kube-state-metrics' limit. Built. Step 5: the dashboard's "Alerts"
    section, its count in the menu and the Overview's notice. Built.
    Tried on the Incus dev cluster from `main` (2026-11-30): in a
    throwaway Project a Job run allocating 600 MB with 128 MB showed
    `JobRunOutOfMemory` and a worker Service whose command exits at once
    `ServiceRestarting`, each with its Resource, in `oup alerts` and the
    dashboard (the menu's count, the Overview's notice and marks, the
    section); a Postgres server created at its maximum got
    `openupstream_postgres_server_storage_growth_blocked{reason="maximum"}`
    with its own namespace; the CPU agent served the disk use of 70 pods;
    all seven customer rules loaded healthy. It showed two wording
    faults, fixed after: a count of restarts rounded down to the
    threshold, and fix texts that said all of a container's files count
    as memory where only `/tmp` does. Not provoked there: a Service
    stopped for its memory (its image's own command runs; the rule's
    metrics were checked with a probe pod in step 1), a disk near its
    limit, and a full server's alert itself (its join was run against
    Prometheus with a simulated series). The cluster sends no alert mail,
    so the route to `"null"` is only checked by the values test.
16. Postgres tiers and prices (decisions 200 to 202,
    [ADR-0018](docs/adr/0018-postgres-tiers-and-storage-prices.md)).
    Built: the `tier` of a Postgres server in the API, SDK 0.15.0, `oup`
    (`--tier`) and the dashboard; the operator's development servers
    (one instance and PgBouncer, no archiving or base backups, the
    leftovers of production deleted); the four Postgres units; weekly
    base backups with 14 days of retention. Tried on the Incus dev
    cluster (2026-11-30, figures in the ADR): a development server's
    objects, a tier change both ways twice, the metered hour; it turned
    up two faults, fixed in #206 (the first base backup of a server made
    production failed) and #207 (`oup` did not wait for a tier change).
    Left to the maintainer: the six prices in the private billing
    service.
17. Events and lasting out-of-memory alerts (decision 203,
    [ADR-0019](docs/adr/0019-resource-events.md)). Built: the out-of-
    memory alerts last until the Resource changes; the events pass,
    `resource_events`, `GET /v1/projects/{id}/events`, SDK 0.16.0's
    `listEvents`, `oup events` (0.10.0) and the dashboard's list under
    the alerts. Tried on the Incus dev cluster from `main` (2026-11-30):
    the migration applied and the pass recorded at once; in a throwaway
    Project a Job run allocating 600 MB with 128 MB was one
    `out_of_memory` event, a run writing 2.5 GB to its root filesystem
    one `evicted` event with the kubelet's message (exceeds the total
    limit of containers 2Gi), and a worker Service whose command exits
    with 0 an `exited` event per restart (6 in its first three minutes,
    the last ones at the crash loop's growing backoff), none from
    deleting it; after the delete its
    events stayed, without its name. `JobRunOutOfMemory` and
    `ServiceRestarting` fired as before. `ServiceOutOfMemory`, with the
    image `examples/memory-hog` (128 MB, `HOG_MB=20`, `HOG_OOM_UNTIL` 3
    minutes after the deploy): the replica stopped for its memory until
    then (last at 21:24:18 UTC) and held 20 MB after that; the alert still
    fired at 22:32, 68 minutes on, where the old one-hour window would
    have ended it, and a memory change ended it within 41 s while its
    `out_of_memory` events stayed. The replica restarted 5 times and 4
    stops were recorded: one stop, most likely the first, was replaced by
    the next before a pass saw it, as the 30 s pass allows. A node restart had shown in the events
    as `crashed` with exit 255 (reason `Unknown`); such stops are now left
    out (#214), which only a unit test covers so far. The dashboard's
    events list was not looked at (`oup events` read the same route).

18. Deploy from a Git repository (decision 229,
    [ADR-0023](docs/adr/0023-deploy-from-git-in-the-customers-ci.md)).
    Built: the GitHub Action `actions/deploy` with its script, tested
    with a fake `oup` (`npm test`), and the workflow `deploy-action.yml`,
    which runs the action's build and push in GitHub Actions on every
    change to it; the website's page "Deploy from Git". Run 2026-12-01:
    in GitHub Actions the action built `examples/Dockerfile` and pushed
    `ghcr.io/openupstream/deploy-action-test:<sha>@<digest>` (an OCI
    index); on a Hetzner dev cluster (`pr-250`) its script with the real
    `oup` refused a Service that did not exist (`no Service nope`), then
    gave an existing Job and Service an image pinned as `<tag>@<digest>`,
    the Job first, both keeping their Variables and sizes, and the pod ran
    that digest. The composite action has not deployed from GitHub to a
    cluster: that needs an Account token of a reachable installation in a
    secret.

19. Trust rules for CI (decision 234,
    [ADR-0024](docs/adr/0024-trust-rules-for-ci.md)). Built: the table
    `account_token_trust_rules`, tokens without expiry, the exchange
    route, `oup`'s exchange and `oup token create --github/--gitlab` and
    `oup token trust`, the dashboard's list, and the deploy action's
    `token-id`; tested with ID tokens signed in the tests (API) and a fake
    `curl` (action). Run 2026-12-02 with real GitHub ID tokens against a
    Hetzner dev cluster (`pr-256`), from a temporary workflow on the pull
    request's branch: creating a rule for `openupstream/openupstream`
    looked up the owner's id (343660500) at GitHub from the cluster; the
    action's script with the published `oup` 0.16.0 exchanged a secret
    before each call and deployed a Service; this branch's `oup` exchanged
    by itself; a token trusting `main` refused the run (`no trust rule …
    branch oidc-trust-rules`); no secret appeared in the run's log.

20. Mail (decisions 240 to 245, 248 to 251, 253, 255, 257, 258, 262 and 265, [ADR-0025](docs/adr/0025-mail.md),
    [ADR-0027](docs/adr/0027-mail-delivery-engine.md)).
    Steps, a pull request each; 1 to 7 are done:
    1. A spike: KumoMTA against a mail sink. Done 2026-12-31 with
       KumoMTA 2026.12.14 in a container, a sink and a webhook receiver
       written for it, nothing kept in the repository (decision 247).
       Seen: each pool leaving from its own address with its own
       greeting name, the second address added to the same interface; a
       destination limited to 2 messages a second taking 9.2 s for 20; a
       550 reported as a bounce and classified `InvalidRecipient`; a 451
       retried and delivered on the third attempt; a bounce notice and a
       complaint report sent to port 25 reported with the envelope
       sender, which carries our Message's id, and the recipient; a
       stranger's relay attempt refused; every outcome pushed to the
       webhook with the Account and a header of ours, and tried again
       while the receiver was down (that those arrived later was not
       checked); queued mail sent after a restart. A message
       signed before the handover verified after SMTP, also with our
       header taken off, and failed after HTTP injection. After it
       KumoMTA was replaced by a sender of our own (decision 248).
    2. Mail domains: the API, the DKIM keys and their records, the
       verification pass, `oup mail domain`, the dashboard. Built
       (decision 255; `control-plane/src/mail`). Rotating the DKIM keys
       (decision 253) is not: it belongs with step 8, before the keys
       are a year old.
    3. The queue and the sender: the tables, the lease and outcome
       routes of the internal API, `operators/src/mail-sender` with its
       turns, limits and retries, tested against a mail sink; its
       manifests and NetworkPolicies. Built (decisions 257 and 258),
       with the mail address agent. Run on a Hetzner cluster
       2026-12-31: mail left from the node's second address past the
       CNI's masquerade, the pod reached nothing but DNS, the internal
       API and port 25, and 40 messages arrived once each through a
       restart of the sender. The sink was in a network namespace on
       the mail node, since Hetzner blocks outgoing port 25.
    4. Sending: `POST …/mail/messages`, grants, `@openupstream/sdk/mail`,
       `oup mail send`. Built (decision 262), with `oup mail grant` and the
       grants on the dashboard. The signature is checked in the tests by a
       verifier of their own. Tried on a Hetzner dev cluster: a Service
       and a Job sent with their grants, a Service without one or with one
       just revoked could not, small Messages went through while large
       ones were refused, and a control plane replica peaked at 248 MB.
    5. Delivery events, the kinds of bounce, the sender's port 25 for
       bounce notices and complaint reports, the Suppression list, the
       webhook, `oup mail log`. Built (decision 265), with the dashboard's
       part. Tried on a Hetzner dev cluster: bounces and complaints
       sent from outside to port 25 reached the sender with their source
       address and were recorded, forged ones and other mailboxes were
       refused or dropped, a pod could not reach that port, and a webhook
       that was down got every event once it was back.
    6. The send limit, probation, pausing, the platform alerts and the
       admins' page. Built (decision 266), with `oup mail status` and the
       e-mail to the owners.
    7. Metering and the price on the website's billing page. Built
       (decision 270). The billing service needs the price of
       `mail_recipients` before step 8; the page says that Mail is not
       available yet, until then.
    8. Going live: the two addresses and their reverse DNS, port 25
       opened by the providers, the zone `oupmail.net`, `abuse@` and
       `postmaster@`, registration with Google Postmaster Tools,
       Microsoft SNDS and JMRP and Yahoo's complaint feedback loop; then
       our own e-mails through it for some weeks (replacing decision
       66) before a customer's, ProjectMatch's first.
21. DNS hosting (decision 246,
    [ADR-0026](docs/adr/0026-dns-hosting.md)). Steps: (1) the
    checks on a dev zone, done 2026-12-31 (decision 252), and
    `oupdns.net` and `oupdns.eu`, set up the same day with automatic
    renewal (decision 267), still without registry lock; (2) DNS zones and records in the data model and the
    API, with both proofs and the zone-file import and export, done
    (decision 254; `control-plane/src/dns`); (3) the
    provider interface, bunny.net's implementation and the operator, with
    the state of each zone and record, the delegation shown and a way for
    admins to have a zone given up, done (decision 256;
    `operators/src/dns`), run against bunny.net with throwaway zones but
    not in a cluster yet; (4) platform records and Domains in a hosted
    zone, done (decision 259; `control-plane/src/dns/domains.ts`), with
    `oup domain point` and the dashboard's Domain card; (5) DNSSEC, done in
    the API and the operator (decision 260; `control-plane/src/dns/signing.ts`); (6) the dashboard's DNS
    section, `oup dns` and the documentation, done (decision 264;
    `cli/src/dns.ts`, `dashboard/src/components/dns.tsx`). Left: switching
    DNS hosting on (`DNS_NAMESERVERS`, with an API key for DNS zones only),
    then the checks through a real delegation (open question 53).

### After v1: ProjectMatch

Migrating ProjectMatch off AWS is the medium-term goal. Its inventory: 18
Lambdas (13 behind Function URLs, 2 SQS consumers, 3 invoked by other
Lambdas), 11 DynamoDB tables, 5 S3 buckets, 3 SQS queues with DLQs, SES,
one CloudFront distribution, SSM/Secrets Manager, KMS. The mapping:

- Lambdas behind Function URLs become one Service (its Express dev server
  already wraps the handlers); the two long async Lambdas become One-off
  jobs; SQS consumers become workers on `SKIP LOCKED`.
- DynamoDB tables move to Postgres; TTLs become a Cron job.
- S3 buckets become Buckets; the SPA becomes a Static site. No S3 event
  notifications or DynamoDB Streams are used, so nothing is missing there.
- The CloudFront Function that routes the site's paths to its prerendered
  files becomes a Function in front of the site's Bucket
  (`examples/functions/site-router`, decision 159), its data (app routes,
  published pages, hubs) a JSON value written at deploy.
- SSM and Secrets Manager become Secrets, plain settings Variables, each
  named by the Service or Job that reads it (decision 170). SES becomes
  Mail (decision 240) once that is live and stays external until then.
  CloudWatch is dropped.
- The KMS key for the listing-site passwords becomes a Key (decision 167):
  the API's Service is granted `encrypt`, the apply worker `decrypt`.

### Gate before the first invoice

Not technical, but no customer is billed before these exist: a company (UG
or GmbH), a data processing agreement (AVV) template, the TOMs, and the list
of subprocessors (Hetzner, netcup, IP-Projects, bunny.net, Mollie, lexoffice
for invoices, Amazon Web Services for SES). Before the first invoice the
billing run must also exist: the monthly rating, invoices through lexoffice
and collection through Mollie, in the billing service (#74, #77). Its
input, metering and the internal usage route, is in this repository
(decisions 114 and 115). Tested on the dev cluster (2026-11-15) with a
Database, a Service of two replicas, a Bucket site and a Cron job every
minute: one hour's events matched what ran (the Database's 256 MB and 1 GB
for the hour, the Service's two 256 MB replicas, the Bucket's 5 MB, 60 Job
runs of about 0.75 CPU seconds as 45.4 CPU seconds and 0.011 GB-hours), and
40 downloads of a 5 MB file as 0.19 GB of the Bucket's egress. Switching to
an IngressRoute per Resource dropped none of 468 requests. The run found
that Traefik names its metrics after the IngressRoute and a hash of the
rule, not the Kubernetes Service (fixed: decision 114's IngressRoute per
Resource), that cAdvisor never sees a short Job run's CPU (fixed: the CPU
agent, decision 115), and that the agent took a pod's new, still empty
cgroup for its end (fixed).

Until then sign-up on the hosted service is closed and `openupstream.com`
offers the waitlist (#86). Passing the gate means: `SIGNUP=open`, which
removes the waitlist's route and turns the website's "Join the waitlist"
into "Create an account", one e-mail to every confirmed address on the list,
then the list deleted, as its privacy notice promises.
