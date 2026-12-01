---
title: Containers
description: Container hosting in Germany. Run your image from any registry as an HTTP service, a worker, a cron job or a one-off job, sandboxed with gVisor.
---

Bring a container image from any registry and run it in one of three ways:

- a **Service** runs continuously, with one or more replicas: an HTTP
  service with a port, or a worker without one
- a **Cron job** runs to completion at the times its schedule names
- a **One-off job** is one run you start yourself, such as a migration

## What you get

- **Two sites.** A Service with two or more replicas is spread over both
  compute sites. A Service with one replica restarts in the other site when
  its own fails.
- **A sandbox per container.** Every container runs under gVisor, and
  every Project is cut off from the others on the network.
- **Pinned images.** A deploy resolves the tag to a digest, so a restart
  runs the same image. Rollouts start the new container before stopping
  the old one, which gets time to finish its requests. An app that must
  never run twice at once, such as a bot, can stop the old container
  first instead.
- **Migrations before each deploy.** A Service can name a Job that runs,
  and has to succeed, before each of its rollouts.
- **Idle cores.** A container is guaranteed the CPU you configure and
  uses idle cores of its server up to once, twice or four times that, as
  you choose ([how CPU is shared](/docs/concepts/#cpu)).
- **Your Databases and Secrets in the environment.** `DATABASE_URL` for
  the Databases a Service names and the Secrets it names are there when
  the container starts; what it does not name is not.
- **A role per Database.** A Service or Job connects to each Database it
  names with a Postgres role of its own, which can do what you grant it.
- **Keys.** A Service or Job can encrypt values with a [Key](/docs/keys/) that
  never leaves the platform, and only the Service or Job you allow can
  decrypt them.
- **Routing and TLS.** A Service is served at a Domain below any path
  prefix, with a certificate, or at a hostname of its own.
- **A live log stream** of every replica and every run.
- **Alerts and events.** The Project shows what only you can fix, such as
  a Service that ran out of memory or keeps crashing, and keeps every
  unexpected stop for 30 days. See [Alerts](/docs/alerts/).

## What to know before you use it

- **No scale to zero, and no autoscaling.** A Service runs the number of
  replicas you set.
- **No image builds on the platform, and no registry.** You build and push
  the image, in your own CI with our GitHub Action if you like: every push
  is built and deployed. See [Deploy from Git](/docs/deploy-from-git/).
- **No persistent disk.** A container may write 2 GiB of scratch data,
  which is gone with the container. Data belongs in a Database or a Bucket.
- **300 Mbit/s per container** in each direction.
- **Logs are not stored.** You see what running containers wrote, and a
  Job's output for a day.
- **A run is never retried**, and a Job runs for 24 hours at most.

## Billing

By memory (GB-hours of the configured size), CPU (CPU-hours of the
configured CPU, at a price for each CPU burst: none, up to 2× or up to 4×;
what a container bursts is not counted) and egress (GB sent to the
internet).

## How to use it

```sh
oup service deploy api --image ghcr.io/acme/api:v3 --port 8080
oup job deploy nightly --image ghcr.io/acme/api:v3 --schedule '0 3 * * *' -- node dist/nightly.js
```

The guides for [Services](/docs/services/) and [Jobs](/docs/jobs/) cover
deploying, scaling, private registries and logs.
