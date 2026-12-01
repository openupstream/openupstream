---
title: Running it yourself
description: openupstream is open source under the AGPL. Where to find what you need to run the platform on your own servers.
---

The whole platform is in
[one repository](https://github.com/openupstream/openupstream) under the
AGPL-3.0. The hosted service runs this code. You can run it yourself, on
servers in any country and at any provider, change it and offer it as a
service; your changes then have to be
published under the same license.

## What it needs

An installation is a single machine, for trying it out and development, or
three or more machines in three or more Sites, with failover, as the hosted service
runs. Each machine is x86_64 with Debian or Ubuntu. The platform itself
takes about this much on it; your Databases, Buckets and containers need
memory and disk on top:

| Machine | RAM for the platform | Disk for the platform |
| --- | --- | --- |
| Single node, for testing (no log history, no Grafana) | about 6 GB | about 10 GB, growing to about 30 GB |
| Single node | about 8 GB | about 10 GB, growing to about 30 GB |
| Three Sites, each of the two compute Sites | about 6 GiB; about 8 GiB with all of the monitoring | about 27 GiB, and about 17 GiB of the volume for Databases |
| Three Sites, the third Site | about 2 GiB; about 3 GiB with all of the monitoring | about 4 GiB |

An install runs all of the monitoring unless you
[switch parts of it off](https://github.com/openupstream/openupstream/blob/main/infra/dev-cluster/README.md)
(`PLATFORM_LOGS=off GRAFANA=off`). The repository's
[README](https://github.com/openupstream/openupstream#self-hosting) has
the current figures, says how they were measured and what else an installation needs: two domains
on bunny.net DNS, an S3 bucket for backups and a way to send e-mail.

## Where to look

- [Self-hosting](https://github.com/openupstream/openupstream/blob/main/docs/self-hosting.md):
  the tools, accounts, credentials and domains the platform needs.
- [Dev cluster](https://github.com/openupstream/openupstream/blob/main/infra/dev-cluster/README.md):
  installs the platform, on machines in three or more Sites or on a single
  machine of your own.
- [Architecture](https://github.com/openupstream/openupstream/blob/main/ARCHITECTURE.md):
  how it is built, and the reasoning behind each decision.
- [Scope](https://github.com/openupstream/openupstream/blob/main/docs/scope.md):
  what version 1 offers and what it leaves out.

## What differs on your own installation

- The dashboard, the API and sign-in are at your platform domain in place
  of `console.openupstream.com`. Sign in with `oup login --api
  https://<your platform domain>/api`, or set `OUP_API_URL`.
- Default hostnames and Buckets are under your customer domain in place of
  `openupstream.app`.
- Sign-up is open unless you close it.
- On a single machine there is one copy of everything: no standby, no
  failover and no second Site.

## Pages for the installation's admins

Users with madAuth's `admin` role see an "Admin" menu in the dashboard:

- **Sites & nodes**: every Site with its role, whose name you change in
  place (it is what `oup sites` shows), every node with its Site, role
  and state, and what is wrong with the nodes' Site labels, each with the
  `kubectl` command that fixes it. Below, how full the nodes are: CPU and
  memory requested, used and free per node, the largest new Database that
  fits now per Home site, and every Project with what its containers
  request and use.
- **Platform**, read-only: the platform's own Databases and components,
  their state, whether a Database failed over, and the Site each part
  runs in, with what needs a look named at the top.
- **Save the key-encryption key**: until an admin has copied the key that
  protects every Secret and Key and confirmed the copy, every page says
  so, and "Platform" shows the key once asked for. Keep it apart from the
  installation: without it, a restored control plane cannot read its
  Secrets.
