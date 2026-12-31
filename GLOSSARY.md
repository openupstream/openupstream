# Glossary

The domain language of openupstream: what customers buy and how the platform
is laid out. Terms only; how each thing is built is in `ARCHITECTURE.md`.

## Customers and ownership

**Account**:
The customer: the party that pays and receives one invoice, and whose
members sign in. Owns one or more Projects.
_Avoid_: tenant, organization, subscription, customer (in code)

**Member**:
A person who can sign in to an Account and act on its Projects, as far as
their role or grants allow.
_Avoid_: user (ambiguous with the customer's own users)

**Login**:
A person's identity at sign-in: their e-mail address, how they sign in
(password, passkeys, the authenticator app, Google, GitHub), their
sessions and their personal API keys. One login can be a Member of several
Accounts; deleting it removes the person from all of them.
_Avoid_: user account, account (that is the customer), user

**Role**:
What a Member may do in the whole Account: `owner` (everything, including
who is a Member, invitations, Account tokens and paying) or `developer`
(every Project and everything in it, but not the Account itself). A Member
may also have no role and only grants.
_Avoid_: admin (madAuth's own role), member as a role name, permission set

**Grant**:
Access to one Resource at a level, such as `read` on one Database, given
to a Member or an Account token, or `decrypt` on one Key, given to a
Service or a Job. For using the Resource, not managing it.
_Avoid_: permission, ACL, share

**Invitation**:
An owner's offer, sent by e-mail, for one address to become a Member with
a role or grants. Accepted by a signed-in person with that address within
7 days.
_Avoid_: invite link (it works only for the invited address)

**Account token**:
A named secret that belongs to the Account rather than to a person, with
the developer role or grants, for CI, tools and scripts outside the
platform. Not a Member's personal API key, and not a Bucket's access key.
_Avoid_: service account, API token, robot, bot

**Trust rule**:
What an Account token for CI has instead of a secret: the CI runs it
trusts, by CI system, repository and optionally branch and environment. A
run they name exchanges its ID token for a short-lived secret of the token.
_Avoid_: trusted publisher, federation, OIDC token (that is the run's own)

**Waitlist**:
The e-mail addresses of people who want to hear when the hosted service
opens for sign-up, each confirmed by its owner. Not Members: they have no
sign-in and no Account.
_Avoid_: newsletter, subscribers, leads

**Hold**:
A reason an Account may not create Resources now, such as a missing
payment method. An Account without Holds may; its existing Resources keep
running either way.
_Avoid_: block, lock, suspension (suspending Resources is something else)

**Project**:
The unit of isolation and lifecycle inside an Account. Every Resource
belongs to exactly one Project; deleting a Project deletes everything in it.
Staging and production are separate Projects.
_Avoid_: tenant, environment, resource group, namespace

**Resource**:
Anything billable that a Project contains: a Postgres server (holding
Databases), a Bucket, a Service, a Job or a Mail domain. A Key is one too, though not billed yet.

## Products

**Database**:
One Postgres database owned by a Project, in a Postgres server, with
roles of its own: what Services, Jobs and grants name.
_Avoid_: cluster, instance (both are implementation words)

**Postgres server**:
The running Postgres of a Project, holding one or more of its Databases;
what is sized, backed up, restored and billed (decision 189). Created
with its first Database, deleted with its last. Its tier says what it is
for.
_Avoid_: cluster, instance

**Tier**:
What a Postgres server is for: production (a standby in a second Site,
backups with point-in-time restore) or development (one instance in its
Home site, no backups, a lower price; for tests and staging). Each has
its own prices; a server can change its tier.
_Avoid_: plan, class, environment

**Postgres version**:
The major PostgreSQL release a Postgres server runs (17, 18, 19): picked
when it is created, changed only by an upgrade the customer asks for, or
after notice before that major's end of life. Minor releases come with
the platform.
_Avoid_: engine version, release

**Bucket**:
An S3-compatible container for objects, owned by a Project.

**Static site**:
A public Bucket served at a Domain. A feature of a Bucket, not a Resource
of its own.
_Avoid_: website, hosting

**Service**:
A customer container image running continuously, with one or more
replicas: an HTTP service with a port, or a worker without one.
_Avoid_: app, deployment, function

**Job**:
A customer container image that runs to completion, with its command,
resources and timeout. A Cron job or the source of One-off jobs, or both.
_Avoid_: task, function

**Guaranteed CPU**:
The share of its server's CPU a Service's or Job's container, or a
Postgres instance, gets at least when the server is busy: the CPU
configured, or a quarter core per GB of a Postgres instance's memory. It
is what is billed; idle cores are used beyond it for free.
_Avoid_: dedicated core, reserved vCPU

**CPU burst**:
How far a Service or Job may use idle CPU of its server beyond the CPU it
configured: not at all (1×), up to twice it (2×, the default) or up to
four times it (4×). The configured CPU is guaranteed whatever the choice
and is what is billed, in CPU-hours at a price for each choice; what is
used beyond it is not counted.
_Avoid_: CPU credits, boost, shared CPU

**Cron job**:
A Job with a schedule: it is started at the times the schedule names.

**Deploy**:
Every stored change of a Service or Job: a new image, new settings, the
same tag resolved again. A Service's deploy ends once it runs on the
change; how long that took, step by step, is its deploy time.
_Avoid_: release, rollout (the Kubernetes step within a deploy)

**Pre-deploy Job**:
The Job a Service names to be run, and waited for, before each of its
rollouts: where a schema change and the grants to the Service's role run.
_Avoid_: release phase, migration job (it may do more than migrate)

**One-off job**:
One run of a Job started through the API, with its own arguments.
_Avoid_: task

**Run**:
One execution of a Job, scheduled or started through the API, from start
to completion.
_Avoid_: execution, invocation

**Front Function** (**Function** for short):
A Project's WebAssembly component that answers the requests of a Route
itself, each request in a fresh instance with limits of its own. It may
call its origins and the internet. Front Function is the name for
customers; the API, `oup` and the code say Function.
_Avoid_: edge function, lambda, worker

**Origin**:
A Bucket or Service of the same Project that a Function names and reaches
by that name.
_Avoid_: backend, upstream

**Secret**:
A named value of a Project, stored encrypted and handed as an environment
variable to the Services, Jobs and Functions that name it.

**Variable**:
A plain setting of one Service or Job: a name with a value that anyone who
may read the Project can see, handed to its containers as an environment
variable. Not for credentials, which are Secrets.
_Avoid_: env var (the mechanism both use), config, setting as a term of
its own

**Key**:
An encryption key of a Project that stays in the platform. Services and
Jobs with a grant call the platform to encrypt or decrypt with it.
_Avoid_: secret (a Secret is handed to the container, a Key never is),
KMS key, access key (a Bucket's)

**Context**:
Strings given with a value when it is encrypted with a Key, such as a user
id, that must be given again to decrypt it. Not secret.
_Avoid_: encryption context, associated data

**Mail**:
The product that sends e-mail for a Project from its Mail domains.
Sending only.
_Avoid_: e-mail service, SES, transactional mail

**Mail domain**:
A domain of the customer's that a Project sends e-mail from, once its DNS
records are verified. Not a Domain: it has no Routes, and the same name
may be both.
_Avoid_: identity, sender domain, sending domain

**Message**:
One e-mail a Project hands to Mail, with one or more recipients.
_Avoid_: mail (the product), e-mail (anything sent, ours included)

**Delivery event**:
What happened to a Message for one recipient: accepted, delivered,
deferred, bounced or complained. Kept 30 days.
_Avoid_: event (a Service's or Job's), notification, status

**Suppression list**:
The addresses a Project's Messages are no longer sent to, because one
does not exist or its recipient complained.
_Avoid_: blocklist (a third party's list of IPs or domains), blacklist

**Webhook**:
The URL a Project names for its Delivery events to be sent to.
_Avoid_: callback, notification URL, endpoint

**Sending pool**:
The addresses a set of Accounts' Messages leave from: the probation pool
for new Accounts, the main pool for those with a clean history.
_Avoid_: IP pool, tier

**Send limit**:
The most recipients an Account's Messages may have in any 24 hours.
_Avoid_: quota (a Postgres server's or a pod's), rate limit

**Probation**:
An Account's first time sending, from the probation pool under a lower
Send limit.
_Avoid_: sandbox, trial

**Pause**:
What stops an Account's sending after too many bounces or complaints, or
by an admin, until an admin lifts it. Its queued Messages wait. No Hold,
which stops an Account from creating Resources.
_Avoid_: suspension, block

## Routing

**Domain**:
A hostname that serves a Project's Routes. Either the Project's default
hostname under the platform's customer domain, or a custom domain whose
ownership the Account has proven.
_Avoid_: host, vhost

**Public Service**:
A Service with a hostname of its own under the platform's customer domain,
which serves only that Service. Not one of the Project's Domains: it has no
Routes of its own to manage, and goes with the Service.
_Avoid_: exposed service, service URL

**DNS zone**:
A domain name whose DNS records the platform hosts for a Project, once the
Account has proven ownership and delegated the domain to the platform's
nameservers. A whole domain or a subdomain; never one below another. To
customers the dashboard says "domain".
_Avoid_: zone alone (a Site is not a zone either), hosted zone, nameserver
domain

**DS record**:
The entry at a domain's registrar (for a subdomain: at its domain's DNS
provider) that has resolvers accept only answers signed with the DNS
zone's key.
_Avoid_: DNSSEC record, delegation signer

**Platform record**:
A record of a DNS zone that points a name, the apex included, at the
platform instead of at addresses. A Domain in a DNS zone of its Project
"points here" when its hostname has one.
_Avoid_: ALIAS, ANAME, flattened CNAME

**Route**:
One entry under a Domain: everything below a path prefix goes to a Bucket, a
Service or a Function of the same Project.

**Routing table**:
All Routes of all Domains. A Domain appears in it at most once.
_Avoid_: route table, ingress

## Infrastructure

**Site**:
One datacenter location of one hosting provider that the platform runs in,
treated as a single failure domain. A compute Site runs Databases, Services
and Jobs; the other Sites (the third Site in production) have only
quorum-only nodes. Which Sites exist is the installation's.
_Avoid_: region, zone, datacenter for a single Site. "Multi-region" may
describe an installation whose Sites are in different regions, as the
hosted service's are.

**Home site**:
The Site where a Database's primary runs when nothing has failed.

**Site id**:
A Site's permanent name in the system, e.g. `site-1` or `hetzner-fsn1`. Its
description, e.g. "Falkenstein (Hetzner)", is what people call it and can
change.

**Default Site**:
The compute Site that is the Home site of what is created without one.

**Quorum-only node**:
A node of a Site that is no compute Site: it keeps etcd's quorum and a copy
of object data and logs, and runs nothing of a customer's.

**Failover**:
Moving a Database's primary, or the public ingress, to another Site because
the current one stopped working. Automatic.

**Failback**:
Moving a Database's primary back to its Home site once that Site is healthy
again. Deliberate, not automatic.
_Avoid_: switchback

## Alerts

**Platform alert**:
An alert the platform's operators fix: a node, a Site, a component of the
platform, or a customer's Database that is not available as promised.
Mailed to the operators, never shown to the customer.
_Avoid_: system alert, internal alert

**Customer alert**:
An alert only the customer can fix, by changing a Resource's settings, a
Hold or their code: a Service out of memory, a Postgres server whose
storage will not grow. Shown in the Project, never mailed to the operators.
_Avoid_: user alert, workload alert, notification

**Event**:
Something that happened to a Service or a Job: a replica or a run stopped
for its memory, crashed, exited or was evicted. Kept 30 days, also after
the alert about it has cleared.
_Avoid_: incident, log entry, Kubernetes event

## Billing

**Usage event**:
A record that a Resource consumed a measured amount of one billable unit
over a time interval. For Mail the unit is the recipient a Message was
accepted for.

**Egress**:
Bytes the platform sends to the internet in HTTP responses for a Project's
Domains and Buckets, and in the Messages it delivers. Traffic inside the
platform and connections a Service opens to the internet are not Egress.
