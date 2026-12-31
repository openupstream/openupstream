# openupstream

Open source cloud infrastructure, hosted in the EU or self-hosted on your
servers.

openupstream gives your apps Postgres, object storage, static sites,
containers and Front Functions behind one routing table, with a
dashboard, an API and a CLI (`oup`). There are two ways to use it:

- **Hosted by us, in the EU.** [openupstream.com](https://openupstream.com)
  runs your databases, services and functions in two regions of Germany
  at two providers (Falkenstein at Hetzner, the Frankfurt region at
  OVHcloud); a third site in Nuremberg (netcup) keeps a third copy of
  your buckets. Your data stays in the EU, and losing any one region or
  provider does not stop your databases or buckets. Deploys and platform
  updates cause no downtime, and services are always on, with no cold
  starts. You pay for what you configure, per CPU-hour and GB-hour, with
  no plan or seat fees; the website
  [compares the prices](https://openupstream.com/#prices-compared) with
  US platforms.
- **Self-hosted, anywhere.** The whole platform is in this repository, and
  the hosted service runs this code. Install it on your own servers, in
  any country and at any provider, and pay only for the hardware. See
  [Self-hosting](#self-hosting) for what it needs.

> **Status: you can self-host it today; the hosted service is not open
> yet.** Postgres, object storage, static sites, containers and Front
> Functions run on our test clusters, on Hetzner Cloud VMs and on a
> machine at home, and you can install them the same way. Nobody runs
> openupstream in production yet, so expect rough edges. To hear when the
> hosted service opens, [join the waitlist](https://openupstream.com/waitlist).
> The [build order](ARCHITECTURE.md#build-order) says what is done and
> what comes next.

## What it offers

| Product | What you get | Billed by (hosted service) |
| --- | --- | --- |
| **Postgres** | A Postgres server of your own with a streaming standby in a second site, automatic failover, connection pooling, backups with point-in-time recovery, pgvector | memory GB-h (CPU included), storage GB-h |
| **Object storage** | S3-compatible buckets, every object stored in three sites | storage GB-h, egress GB |
| **Static sites** | A public bucket served at your domain, SPA fallback, TLS | through object storage |
| **Containers** | Your image from any registry as an HTTP service, cron job or one-off job, sandboxed with gVisor | CPU-hours, memory GB-h, egress GB |
| **Front Functions** | Your WebAssembly component in front of your site, answering a route's requests: rewrite, redirect, answer, call your buckets, services and the internet | requests, CPU time, egress GB |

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

**Deploy from Git**: a GitHub Action
([`actions/deploy`](actions/deploy/action.yml)) builds your repository's
Dockerfile in your own CI, pushes the image to your registry (GHCR by
default) and deploys it to your Services and Jobs, pinned by digest.

Not offered, on purpose: queues (use `SELECT … FOR UPDATE SKIP LOCKED` on your
Postgres), receiving mail, CDN. Sending mail is being
built ([ADR-0025](docs/adr/0025-mail.md)). The full list and the reasons are
in [docs/scope.md](docs/scope.md). DNS hosting is being built and serves
nothing yet ([ADR-0026](docs/adr/0026-dns-hosting.md)); until then, point your
DNS at openupstream from your own provider.

## Self-hosting

A self-hosted installation offers the same products as the hosted service,
in sites you choose. It comes in two layouts:

| Layout | What it is for |
| --- | --- |
| **Single node** | Trying it out and development. One machine holds one copy of everything: no failover, and losing the machine loses everything but the database backups. |
| **Three sites** | Everything, failover included: the layout of the hosted service. Sites 1 and 2 run your databases and containers; site 3 only keeps quorum and a third copy of the objects. |

Each machine is x86_64 with Debian or Ubuntu. The table says what the
platform itself takes on it: the operating system, Kubernetes and
openupstream's own services. Your databases, buckets and containers need
memory and disk on top of that.

| Machine | RAM for the platform | Disk for the platform |
| --- | --- | --- |
| Single node, for testing (no log history, no Grafana) | about 6 GB | about 10 GB, growing to about 30 GB |
| Single node | about 8 GB | about 10 GB, growing to about 30 GB |
| Three sites, site 1 and site 2, each | about 6 GiB; about 8 GiB with all of the monitoring | about 27 GiB, and about 17 GiB of the volume for databases |
| Three sites, site 3 | about 2 GiB; about 3 GiB with all of the monitoring | about 4 GiB |

The single node's figures and the three sites' without all of the
monitoring are measured on our test clusters (November 2026); the three
sites' with all of the monitoring are estimates from them. By default an
install runs all of the monitoring: the platform's log history (Loki),
Grafana and, on three sites, a second Prometheus, which a test
installation can [switch off](infra/dev-cluster/README.md). The disk
grows because Prometheus keeps 15 days of metrics, up to 18 GB on one
machine. A site may have more than one machine.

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
