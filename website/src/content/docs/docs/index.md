---
title: Documentation
description: How to use openupstream. Guides for Databases, Buckets, static sites, Services, Jobs, deploying from Git, Front Functions, Domains, Secrets, Keys, logs, alerts and usage, and the reference for oup, the API and the SDK.
---

These pages say how to use openupstream. What each product is, and what to
know before you choose it, is on the product pages:
[Postgres](/postgres/), [Object storage](/object-storage/),
[Static sites](/static-sites/), [Containers](/containers/) and
[Front Functions](/front-functions/).

:::note[Status: self-host it today; the hosted service is not open yet]
You can [install openupstream on your own servers](/docs/self-hosting/)
today; to hear when the hosted service opens,
[join the waitlist](/waitlist/). The docs describe version 1 and say where
something is planned and not built.
:::

## Where to start

- [Getting started](/docs/getting-started/): from signing in to a running
  Service with a Database.
- [Accounts, Projects and Sites](/docs/concepts/): how things belong
  together, and what happens when a site fails.

## Three ways to work

- **`oup`**, the command line tool, for your terminal and your CI. See the
  [reference](/docs/reference/cli/). On GitHub, a GitHub Action builds
  and deploys every push: [Deploy from Git](/docs/deploy-from-git/).
- **The dashboard**, at `console.openupstream.com` for the hosted service.
  Its Project page shows every Resource with its state, what it uses now,
  the alerts and what happened, and creates, changes and deletes most
  Resources. Its Account page shows the Members, their roles and grants,
  and the Account tokens. Its `/cli` page is the `oup` reference.
  Passwords and Secret values are never typed into it: they go to `oup`.
- **The [API](/docs/reference/api/)**, directly or through the
  [TypeScript SDK](/docs/reference/sdk/). `oup` and the dashboard are
  built on it, so everything they do, you can script.

## Not offered, on purpose

- **Queues.** Use `SELECT … FOR UPDATE SKIP LOCKED` on your Postgres;
  pg-boss and Graphile Worker package the pattern. You get transactional
  enqueue and one service less to depend on. A Service without a port is
  the worker.
- **Mail.** Sending from your own domain is planned and not there yet
  ([what it will cost](/docs/billing/#prices)); until then use SES, Resend, Scaleway TEM or similar. Receiving mail
  will not be offered.
- **A CDN.** Put one in front if you want a global edge. Ingress is in
  Germany.
- **Stored logs and alerts of your own.** There is a
  [live log stream](/docs/logs/), and nothing is kept. A fixed set of
  [alerts](/docs/alerts/) shows what only you can fix; nothing is mailed.
- **Building images on the platform.** Bring a built image from any
  registry, or build it in your own CI: see
  [Deploy from Git](/docs/deploy-from-git/).
- **Databases that scale to zero.** A Database is always on.
- **Synchronous writes across sites.** After the loss of a whole site, the
  last seconds of writes can be missing.
