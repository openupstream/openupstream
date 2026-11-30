# openupstream

Open source cloud infrastructure, hosted in the EU or self-hosted on your
servers.

openupstream gives your apps Postgres, object storage, static sites and
containers behind one routing table, with a dashboard, an API and a CLI
(`oup`). There are two ways to use it:

- **Hosted by us, in the EU.** [openupstream.com](https://openupstream.com)
  is run from Germany, in three sites at three hosting providers. Your data
  stays in the EU, and losing any one site or provider does not stop your
  databases or buckets. You pay for what you configure, per CPU-hour and
  GB-hour, not per plan.
- **Self-hosted, anywhere.** The whole platform is in this repository, and
  the hosted service runs this code; only its billing, which takes
  payments and writes invoices, is a private service next to it. Install
  the platform on your own servers, in any country and at any provider,
  and pay only for the hardware. See [Self-hosting](#self-hosting) for
  what it needs.

> **Status: pre-alpha.** Version 1 is being built. The hosted service is
> not open for sign-up yet
> ([join the waitlist](https://openupstream.com/waitlist)). Self-hosting
> works today: the install scripts set up the three-site layout the hosted
> service will run on, tested on Hetzner Cloud VMs and on a machine at
> home. Nobody runs it in production yet, so expect rough edges. What
> works today is in the [build order](ARCHITECTURE.md#build-order).

## What it offers

| Product | What you get | Billed by (hosted service) |
| --- | --- | --- |
| **Postgres** | A Postgres server of your own with a streaming standby in a second site, automatic failover, connection pooling, backups with point-in-time recovery, pgvector | memory GB-h (CPU included), storage GB-h |
| **Object storage** | S3-compatible buckets, every object stored in three sites | storage GB-h, egress GB |
| **Static sites** | A public bucket served at your domain, SPA fallback, TLS | through object storage |
| **Containers** | Your image from any registry as an HTTP service, cron job or one-off job, sandboxed with gVisor | CPU-hours, memory GB-h, egress GB |
| **Functions** (being built) | Your WebAssembly component answering a route's requests: rewrite, redirect, answer, call your buckets, services and the internet | not decided yet |

Around them:

- **Projects**, e.g. staging and production, under one account, each
  isolated from the others.
- **Routing** with automatic TLS, on a default hostname or your own domain:
  `domain → (path prefix → bucket | service | function)`.
- **Secrets**, stored encrypted and injected as environment variables into
  the services and jobs that name them.
- **Live logs and usage**: a log stream per service and job, and the
  current CPU and memory use of every database, service and job, with
  each database's disk use.

Not offered, on purpose: queues (use `SELECT … FOR UPDATE SKIP LOCKED` on your
Postgres), transactional mail, DNS, CDN. The full list and the reasons are
in [docs/scope.md](docs/scope.md).

## Self-hosting

A self-hosted installation offers the same products as the hosted service,
in sites you choose. It comes in two layouts:

| Layout | Machines | RAM | Disk | What it is for |
| --- | --- | --- | --- | --- |
| **Single node** | One x86_64 Linux machine (Debian or Ubuntu) | 8 to 12 GB for the platform itself | About 25 GB used after the install, operating system included | Trying it out and development. One copy of everything: no failover, and losing the machine loses everything but the database backups. |
| **Three sites** | Three or more x86_64 Linux machines or VMs: two or more that run workloads, one that only keeps quorum and a third copy of the objects | 24 GiB in all: 10 GiB on each of the two workload machines, 4 GiB on the third | 260 GiB in all: 60 GiB on each machine, and a 40 GiB volume for databases on each of the two workload machines | Everything, failover included. The layout of the hosted service. |

These are the sizes we have run, not measured minimums. The three-site
figures are the defaults of our development cluster, which also runs on
three Hetzner Cloud `cpx32` VMs; as three VMs on one machine it needs a
host with 28 GB of RAM. What your databases, buckets and containers use
comes on top.

Both layouts also need:

- two domains in a [bunny.net](https://bunny.net) DNS zone, one for the
  platform and one for your apps' default hostnames,
- an S3 bucket for database backups, in a location where none of your
  databases run,
- a way to send the sign-in e-mails (Amazon SES), or `MAIL=log` to write
  them to the log instead.

Nothing has to be reachable from the internet for a single node at home.

[docs/self-hosting.md](docs/self-hosting.md) walks through the tools,
accounts, credentials and domains, and
[infra/dev-cluster](infra/dev-cluster/README.md) installs the platform onto
either layout. The folder is named after what we use it for today; its
three-site install runs on any k3s cluster with nodes in three or more
sites, cloud VMs or dedicated servers.

## Repository layout

```
control-plane/   API: accounts, projects, routing table, secrets, metering, provisioning
dashboard/       Next.js web UI, served on a cluster by its own nginx image
website/         openupstream.com: a page per product and the docs under /docs (Astro Starlight)
cli/             `oup` command line tool
sdk/             @openupstream/sdk, TypeScript client used by cli and dashboard
operators/       Kubernetes reconcilers (routing table → IngressRoutes, database → CloudNativePG)
function-runner/ Rust: runs every Project's Functions (WebAssembly components, wasmtime)
images/          Dockerfiles for our own images (Postgres, PgBouncer)
examples/        Demo apps that prove each build step (notes, spa-api, worker, functions/)
infra/           The cluster itself: install scripts, Helm values, Garage config
docs/            Scope, self-hosting, decision records (adr/), runbooks
```

## Stack

On every installation:

- k3s, with gVisor (`runsc`) as the RuntimeClass for customer workloads
- Traefik and cert-manager for ingress and TLS
- CloudNativePG for the databases, with backups to an S3 bucket
- Garage for object storage
- wasmtime for Functions, in one shared runner written in Rust
- madAuth for sign-in and API keys
- Prometheus, Loki and Grafana for the platform's own monitoring
- bunny.net DNS, with health checks for active-active ingress where there
  are two or more workload sites
- Node.js 24 and TypeScript throughout the control plane, which meters
  usage into Postgres and rates it monthly

On the hosted service only:

- Three sites at three providers, all in Germany: Hetzner Falkenstein and
  OVHcloud Limburg (compute), netcup Nuremberg (quorum and third storage
  copy), with database backups in Hetzner Object Storage
- Invoices through lexoffice, payments through Mollie (card, PayPal or
  SEPA Direct Debit), in a private billing service

Details and the reasoning behind each choice: [ARCHITECTURE.md](ARCHITECTURE.md).

## Development

```sh
npm install
npm run build
npm test
```

This needs Node.js 24. The control plane's tests also need Docker, or a
Postgres server in `TEST_DATABASE_URL`; see
[control-plane/README.md](control-plane/README.md). Each workspace has its
own README with the parts that are specific to it.

[CONTRIBUTING.md](CONTRIBUTING.md) says how to propose a change,
[GLOSSARY.md](GLOSSARY.md) defines the terms used here (account, project,
site, …), and [SECURITY.md](SECURITY.md) says how to report a vulnerability.

---

Created by David Neuy and
[contributors](https://github.com/openupstream/openupstream/graphs/contributors).

## License

[AGPL-3.0-only](LICENSE). You can run openupstream yourself, modify it and
offer it as a service; if you do, your modifications must be published under
the same license.
