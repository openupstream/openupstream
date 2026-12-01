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
| [Front Functions](/front-functions/) (new) | Your WebAssembly code in front of a site or a Service: routing, redirects, headers, small APIs, a fresh instance per request | requests, CPU time, egress |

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

- **Your data stays in the EU.** The hosted service is multi-region: it
  runs in three regions of Germany (Falkenstein, the Frankfurt region and
  Nuremberg), at three hosting providers.
- **One site can fail.** Databases and Buckets keep working, and so do
  Services with two or more replicas. A Service with one replica restarts
  in the other site.
- **Open source.** The whole platform is in
  [one repository](https://github.com/openupstream/openupstream) under the
  AGPL. The hosted service runs this code, and you can
  [run it yourself](/docs/self-hosting/), anywhere.
- **Few parts.** Five products and one routing table, each documented with
  what it does and what it does not do.

## Not offered, on purpose

Queues, transactional mail, DNS, a CDN, stored logs, image builds and
databases that scale to zero are left out of version 1. The
[overview of the docs](/docs/#not-offered-on-purpose) says what to use in
their place.
