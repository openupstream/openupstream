# Scope of version 1

Terms are defined in [GLOSSARY.md](../GLOSSARY.md). Customer data stays in
the EU; today everything runs in Germany, in three Sites at three providers
(Falkenstein, Frankfurt region, Nuremberg). Losing any one of them does not
stop your Databases or Buckets, nor Services with two or more replicas;
single-replica Services restart in the other Site. Updates of the
platform and its nodes do not stop them either (decision 163). A self-hosted
installation runs in Sites of its own choosing, two compute Sites or more
(decision 150); `oup sites` and the dashboard list them, and the
dashboard's "Sites & nodes" page shows its admins every node and what is
wrong with their Site labels (decision 153) and how full each node is and
how much each Project requests and uses (decision 183), and its "Platform" page,
read-only, the health of the platform's own Databases and components and
the Site each runs in (decision 164).

## Offered

An Account holds Projects (for example, one for staging and one for
production). Everything below belongs to one Project; deleting the Project
deletes it all.

1. **Postgres** (a Service or Job reaches only the Databases it names,
   with a role of its own or as the owner, decision 173): one Postgres instance per Database via CloudNativePG, the
   primary in its Home site (Falkenstein by default) and a streaming standby
   in the Frankfurt region (async), automatic failover, a read URL on the
   standby for queries that must not load the primary, PgBouncer
   (transaction pooling; session features such as `LISTEN` need a direct
   connection), always on with a 256 MB floor, memory and storage
   resizable (more memory without a restart), a guaranteed CPU share
   that follows the memory (a quarter core per GB, no CPU limit), storage growing by itself as it fills (unless the customer
   turns that off or sets a maximum), backups and point-in-time
   recovery of the last 14 days into a new Database (also of a deleted
   one, within that window), pgvector enabled. A development server
   (decision 201), for tests and staging, runs one instance in its Home
   site with no standby and no backups, at a lower price; it can be
   switched to production and back. You pick the Postgres major when
   creating a server (17, 18 or 19; 18 by default); minor versions are
   updated for you; the major is shown and changes only when you ask
   (an upgrade with minutes of downtime, no way back; point-in-time
   restore to before it from the old major's backups for 14 days), or
   after notice before it reaches end of life. Several
   Databases of a Project may share one Postgres server (decision 189),
   which is what is sized and billed, each Database with its own roles
   and Poolers, so one service's tables stay out of another's reach
   without a second server. No Postgres port faces the internet: a Member
   connects with `oup pg proxy`, a Cloudflare Worker through a tunnel the
   customer runs as a Service (decision 239).
2. **Object storage**: S3-compatible Buckets (Garage), every object stored in
   three Sites. Reads and writes keep working when one Site is down. Each
   Bucket has an access key of its own and is reached at its own hostname,
   `<bucket>.s3.openupstream.app`. CORS rules are set through the S3 API,
   so browsers can upload with presigned URLs. Deleting a Bucket deletes
   its objects; nothing is kept.
3. **Static sites**: a public Bucket served at a Domain through the routing
   table, below any path prefix, SPA fallback, cache headers set by
   `oup site deploy`, compression. A feature of object storage, not a
   separate product.
4. **Containers**: the customer's image from any registry, in three modes:
   Service (HTTP), Cron job, One-off job, each with a command of its own
   instead of the image's if wanted. gVisor sandbox. Scales 1..N, no
   scale-to-zero. The configured CPU is guaranteed and billed, and idle
   cores are used up to once, twice (the default) or four times it, as the
   customer chooses, at a price per configured core-hour for each choice;
   memory is the configured size. A deploy starts the new
   version before it stops the old one, unless the Service is set to stop
   first (for apps that must never run twice). Each pod has 2 GiB of scratch disk and 300 Mbit/s each
   way, less while its node's uplink is nearly full.
   Deploy from a Git repository: our GitHub Action builds the Dockerfile
   in the customer's CI, pushes to their registry and deploys the image
   pinned by digest to the Services and Jobs it names (decision 229).
5. **Routing**: `Domain → [(path prefix → Bucket | Service | Function)]` per Project,
   automatic TLS. Every Project gets a default hostname, and a Service may
   ask for one of its own (public, decision 182); custom domains are
   added after a TXT-record ownership check and CNAME to the platform's
   ingress hostname, which gets them a certificate of their own.
   **DNS hosting** (decision 246; built so far: the
   API, the serving and Domains in a hosted zone, DNSSEC in the API, not yet the dashboard's pages and `oup dns`): a Project may hold the
   DNS zone of a domain, with all its records (A, AAAA, CNAME, MX, TXT,
   CAA, SRV, NS), zone-file import and DNSSEC, managed in the dashboard,
   `oup` and the API. The customer delegates the domain to our nameserver
   names; an apex domain then points at the platform and follows a failed
   Site like any other hostname, and a Domain needs neither the TXT record
   nor a CNAME set by hand, and says so when a CAA record blocks its
   certificate (decision 259). The queries are answered by bunny.net's
   network. A customer may bring a whole domain or just a
   subdomain; a subdomain's records move along when the domain follows
   (decision 254). Free; an Account may have 10 zones of up to 1,000
   records.
6. **Secrets**: encrypted key-value store injected as environment variables.
   Each Service, Job and Function names the Secrets it reads and carries
   its plain settings as Variables (decisions 170 and 216); a Secret that
   none names reaches no container.
7. **Log stream**: a live tail of a Service's, job's or Function's output.
8. **Front Functions** (Functions for short, decision 212): code of the
   customer's that answers a Route's requests itself, as a CloudFront Function or Lambda@Edge does: a WebAssembly
   component (`wasi:http/proxy`, from Rust, Go, JavaScript, Python and
   more) that may rewrite, redirect, answer, call the Project's Buckets
   and Services by name and the internet, and read or write bodies. Each
   request runs in a fresh instance with its own memory limit, CPU budget
   and deadline (at most 60 s), in one shared runner (decision 159), and
   at most its `concurrency` of a Function's requests (default 10, at most
   100) run at once per Site; one more is answered 429 with `Retry-After`,
   not billed (decision 227).
   Billed by requests and CPU time, memory included (decision 211).
   Built: the runner, and the API (decision 216): a component is uploaded
   by its bytes (at most 32 MiB) and a Function names it, its limits, the
   Buckets and Services it reaches and its Secrets and Variables; a Route
   may target it; the Functions operator gives them to the runner and a
   Route to a Function is served (decision 217); metering: each
   Function's requests, CPU time and response bytes become hourly usage
   events, and the Project's usage shows its last hour (decision 218); its
   log, a line per request and what it wrote (decision 219); `oup function
   deploy`, `list`, `show`, `delete`, `logs` and `oup route add
   --function`, the SDK's methods and the dashboard's Functions section,
   which shows and deletes (a component is deployed with `oup`). Run end
   to end on a dev cluster. Admission per Function (decision 227): the
   concurrency limit and the runner's memory guard (503 when full, an
   alert of ours), built and tested locally, not yet on a cluster.
9. **Keys**: encryption keys that never leave the platform. A Service or
   Job encrypts and decrypts small values (up to 4096 bytes) through a
   call, with a permission per Service for each direction, so the Service
   that stores a customer's password need not be able to read it back.
   Every call is recorded for 30 days. Software keys, not a hardware
   security module. Built (decisions 167 to 169): `oup key`, the SDK's
   `@openupstream/sdk/keys` for containers, and the dashboard's read-only
   list with the newest calls.
10. **Mail** (decision 240, designed; Mail domains, sending and the sender
    are built, decisions 255, 258 and 262, and so are Delivery events, the
    Suppression list and the webhook, decision 265; the send limit and
    billing are not, and it is not live yet):
    sending e-mail from
    your own domain through the API, as Amazon SES does. You add a Mail
    domain to a Project and set the DNS records it names (DKIM, and
    optionally a bounce subdomain for SPF); once they resolve, the
    Project sends from any address at it: an API call with an Account
    token, or from a Service or Job without a secret. We deliver it
    ourselves, from servers in Germany, with no other provider in
    between. What happened to each message (delivered, deferred,
    bounced, complained) is kept 30 days and sent to a webhook; addresses
    that do not exist or complained go on the Project's Suppression list and
    are not mailed again. A new Account sends under a lower send limit from
    separate addresses until it has a clean history, and an Account with
    too many bounces or complaints is paused. For transactional mail
    (codes, notifications, receipts): an Account sends to at most 10,000
    recipients a day unless it asks for more. Sending only, no SMTP, and
    you send finished content: no templates.

Billed by memory GB-h (configured limit), CPU-hours of Services and Jobs
(configured CPU, at a price for each CPU burst: 1×, 2× or 4×; what a
pod uses beyond it is not counted), storage GB-h and egress GB (HTTP
responses served to the internet), and a Function's requests and CPU
time (decision 211), and Mail by recipients (€0.25 net per 1,000, a
message's bytes counting as egress; decision 244). A Postgres server's memory and
storage have prices of their own, for production and for development
servers (decisions 200 and 201): its standby, CPU and backups are in
them. Copies in other Sites are
included in the unit price, not billed separately. A month whose usage
comes to less than €1 net is not charged and gets no invoice; from €1
the whole amount is charged (decision 209). The unit prices are published
on the website's billing page, with a production app at the default
sizes as an example: €9.81 net, €11.67 with VAT, in a 730-hour month
(decision 223).

Anyone can sign up; a payment method (card, PayPal or SEPA direct debit) is needed
before the first Database, Bucket or Service is created. Until the hosted
service can invoice, its sign-up is closed: `openupstream.com`, the product's welcome page
with a page per product and the documentation, says it is coming soon and
takes e-mail addresses for a waitlist at `/waitlist` (double opt-in), to
tell them when it opens. Whoever runs openupstream themselves has open
sign-up by default and can close it the same way. The hosted service
itself, with its dashboard, is at `console.openupstream.com`.

An Account's Members are owners or developers (every Project, but not
the Account itself), or have no role and only grants: access to single
Databases at a level, such as read-only for an analyst. Owners change
roles and grants and remove Members, and Postgres roles a Member may no
longer use are dropped within the next operator pass, as are those of a
deleted user and of a revoked API key. Account tokens give CI and tools
outside the platform the developer role or such access without belonging
to a person: owners create them with an expiry of at most a year, roll
their secret and revoke them. A token for CI has trust rules instead of a
secret (decision 234): the runs of a GitHub repository or a GitLab.com
project, optionally of one branch or environment, exchange their OIDC ID
token for a secret valid 15 minutes, so CI stores none. Owners invite people by e-mail with a role
or with grants; the link works for 7 days, only for the invited address,
and invited people may sign up while sign-up is closed. An Account token
can be limited to the addresses it is used from, and the owners get an
e-mail 14 days before a token expires.

## Deliberately not offered

- **Queues.** Use `SELECT … FOR UPDATE SKIP LOCKED` on your Postgres; pg-boss
  and Graphile Worker package the pattern. You get transactional enqueue for
  free and one service less to depend on.
- **Receiving mail.** Mail sends only; the bounces and complaint reports
  it takes in are its own. Mailboxes and inbound routing are another
  product: use your mail provider.
- **Mail templates.** You send finished content; the platform stores no
  templates and fills none in.
- **CDN.** Put Cloudflare in front if you want a global edge. Our ingress
  is in Germany and says so. (DNS was listed here until decision 246.)
- **Logs and alerting as a product.** A live log stream only, nothing stored.
  We run Loki/Grafana for our own components, not for yours. Your Project
  shows a fixed set of alerts on its own Resources (decision 199: a
  Service or a Job run out of memory, a Service near its memory or
  restarting, a Service or a run near its disk, a Postgres server whose
  storage will not grow), and what happened to your Services and Jobs
  (a stop for memory, a crash, an eviction) for 30 days (decision 203),
  but you define no alerts of your own and nothing is mailed.
- **Building images on the platform.** Bring a built image from any
  registry; we do not build from source or host a registry. To deploy from
  a Git repository, our GitHub Action builds the image in your own CI,
  pushes it to your registry and deploys it (decision 229); other CI
  systems run the same three steps.
- **Scale-to-zero databases.** A cold start of 5–15 s on the first query is a
  worse experience than paying a few cents a day for an idle instance.
- **Synchronous multi-site writes.** RPO is seconds, not zero.

## Acceptance

Small demo apps prove each build step (see `ARCHITECTURE.md`). The first real
customer, [ProjectMatch](https://projectmatch.io), migrates from AWS after
v1; its inventory and mapping are in `ARCHITECTURE.md`.
