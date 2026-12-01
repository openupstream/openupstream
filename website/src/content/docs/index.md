---
title: openupstream
description: Open source cloud infrastructure, hosted in the EU or self-hosted on your servers. Postgres, object storage, static sites, containers and Front Functions.
template: splash
hero:
  tagline: Open source cloud infrastructure, hosted in the EU or self-hosted on your servers. Postgres, object storage, static sites, containers and Front Functions.
  actions:
    # One of the two shows: the waitlist while sign-up is closed, else sign-up (src/lib/signup.ts).
    - text: Join the waitlist
      link: /waitlist/
      icon: right-arrow
      attrs:
        data-when: closed
    - text: Create an account
      link: https://console.openupstream.com/
      icon: right-arrow
      attrs:
        data-when: open
        data-console: /
    - text: Read the docs
      link: /docs/
      variant: secondary
    - text: Source on GitHub
      link: https://github.com/openupstream/openupstream
      icon: external
      variant: minimal
---

:::note[Status: self-host it today; the hosted service is not open yet]
You can [install openupstream on your own servers](/docs/self-hosting/)
today. Nobody runs it in production yet, so expect rough edges. To hear
when the hosted service opens, [join the waitlist](/waitlist/). These pages
describe version 1 and say where something is planned and not built.
:::

## What you get

| Product | What it is | Billed by |
| --- | --- | --- |
| [Postgres](/postgres/) | Postgres with a standby in a second site, automatic failover, backups with point-in-time recovery and pgvector, or a development server at a lower price | memory (CPU included), storage |
| [Object storage](/object-storage/) | S3-compatible Buckets, every object stored in three sites | storage, egress |
| [Static sites](/static-sites/) | A Bucket served at your domain, with TLS and SPA fallback | through object storage |
| [Containers](/containers/) | Your image from any registry as a Service, a Cron job or a One-off job, sandboxed with gVisor | memory, CPU, egress |
| [Front Functions](/front-functions/) | Your WebAssembly code in front of a site or a Service: routing, redirects, headers, small APIs, a fresh instance per request | requests, CPU time, egress |

Everything lives in a Project, for example one for staging and one for
production. One routing table per Project sends each domain and path to a
Bucket, a Service or a Function.

Around them: [Secrets](/docs/secrets/) handed to the Services that name
them, [Keys](/docs/keys/) that encrypt what your app stores without
leaving the platform, a [live log stream](/docs/logs/),
[alerts](/docs/alerts/) on what only you can fix, and
[Account tokens](/docs/concepts/#accounts-and-members) for CI and BI
tools. Work from [`oup`](/docs/reference/cli/), the dashboard or the
[API](/docs/reference/api/).

## Why openupstream

- **Your data stays in the EU.** Everything runs in Germany, at providers
  with their own data centres there.
- **Two regions, two providers.** Your Databases, Services and Functions
  run in Falkenstein (Hetzner) and in the Frankfurt region (OVHcloud). A
  third site in Nuremberg (netcup) keeps a third copy of your Buckets and
  the deciding vote; backups go to Hetzner in Nuremberg. When a region
  fails, Databases and Buckets keep working, and so do Services with two
  or more replicas; a Service with one replica restarts in the other
  region ([what happens when a Site fails](/docs/concepts/#when-a-site-fails)).
- **Deploys without downtime.** A deploy starts the new version, sends it
  requests once it is ready, and gives the old one time to finish its
  requests ([rollouts](/docs/services/#images-and-rollouts)). Updates of
  the platform and its servers do not stop your apps either. Only a
  Service you set to stop first, for an app that must never run twice,
  pauses for seconds.
- **No cold starts.** Services and Databases are always on, so the first
  request after a quiet night is as fast as any other. Neither scales to
  zero and has to wake up.
- **Production included in the price.** A production Postgres server's
  price includes its standby in the other region, its CPU and 14 days of
  point-in-time restore. The CPU you configure for a Service is
  guaranteed, not a share of a core that others may be using
  ([CPU](/docs/concepts/#cpu)).
- **No plans, no seats.** You pay per hour for the memory, CPU and
  storage you configure, and for egress. No plan, seat or workspace fees,
  and a month under €1 is not charged ([prices](/docs/billing/#prices)).
- **Open source.** The whole platform is in
  [one repository](https://github.com/openupstream/openupstream) under the
  AGPL. The hosted service runs this code, and you can
  [run it yourself](/docs/self-hosting/), anywhere.
- **Few parts.** Five products and one routing table, each documented with
  what it does and what it does not do.

## Prices compared

List prices of 1 December 2026, before VAT, for a month of 730 hours.
Ours are in euros, the others in US dollars, as each provider lists
them (1 EUR = 1.0907 USD, the ECB's rate of that day). All our unit
prices are on the [billing page](/docs/billing/#prices).

| | openupstream | Render | Fly.io | Railway |
| --- | --- | --- | --- | --- |
| Postgres with a standby, 2 GB memory, 10 GB storage | **€45.80** | $86 | $74.80 | – |
| Always-on Service, 1 CPU, 2 GB memory | **€23.36** | $25 | $33 (dedicated CPU) | $40 at full use |
| Always-on Service, shared CPU, 2 GB memory | **€18.25** (0.25 cores guaranteed, up to 1 core whenever cores are idle) | – | $13.39 (0.125 cores guaranteed, bursts while a balance lasts) | up to $20 for 2 GB, + $20 per vCPU used |
| Egress, per GB | **€0.01** | $0.15 | $0.02 | $0.05 |
| Fee per workspace, per month | **none** | $0 (Hobby, one seat) or $25 (Pro) | – | $5 or $20, spent on usage |

A dash means we did not compare it.

- **Postgres.** Our price includes the standby in the other region and
  14 days of point-in-time restore. Render bills the standby as a second
  instance ([1c-2g](https://render.com/pricing), 2 × $40, and 2 × 10 GB
  at $0.30, [high availability](https://render.com/docs/postgresql-high-availability)).
  Fly.io's [Starter plan](https://fly.io/docs/mpg/) ($72, shared CPU)
  includes high availability; storage is $0.28 per GB. Heroku offers high
  availability from [Premium-0](https://www.heroku.com/pricing): 4 GB of
  memory and 64 GB of storage for $200, €100.40 here.
- **Services.** In the first row our CPU is 1 core guaranteed, which
  may also use idle cores, up to 2 cores. In the second it is 0.25 cores
  guaranteed, which may use idle cores up to 1 core (a CPU burst of 4×)
  for as long as they are idle. Render's plan is
  [1c-2g](https://render.com/pricing). Fly.io's
  [performance-1x](https://fly.io/docs/about/pricing/) is a dedicated
  core. Its shared-cpu-2x costs less and guarantees 0.125 cores; each of
  its two vCPUs runs at up to 100% only while a burst balance of at most
  500 seconds lasts, then falls back to that guarantee
  ([CPU performance](https://fly.io/docs/machines/cpu-performance/)). [Railway](https://railway.com/pricing)
  bills what a Service uses, memory and CPU alike, $10 per GB and $20
  per vCPU a month, so an idle one costs less there.
- **Egress.** Render includes 5 GB to 1 TB a month, depending on the
  plan. Fly.io's price is for North America and Europe. AWS charges $0.09
  per GB to the internet after 100 GB a month; Cloudflare R2 charges
  nothing for egress.

## Not offered, on purpose

Queues, transactional mail, DNS, a CDN, stored logs, image builds and
databases that scale to zero are left out of version 1. The
[overview of the docs](/docs/#not-offered-on-purpose) says what to use in
their place.
