---
title: Services
description: Deploy a container image as a Service, scale it, pull from a private registry, run a worker without a port, and know how rollouts and restarts behave.
---

A Service is your container image running continuously, with one or more
replicas. What it offers and what it leaves out is on the
[Containers product page](/containers/).

## Deploy

```sh
oup service deploy api --image ghcr.io/acme/api:v3 --port 8080
```

`oup service deploy` brings the Service to what the flags say. It creates
the Service the first time; later it changes what differs, and flags you
leave out keep what the Service has. To build and deploy every push to
your repository, see [Deploy from Git](/docs/deploy-from-git/).

| Flag | Default | Meaning |
| --- | --- | --- |
| `--image <ref>` | | The image, from any registry. Without a tag it means `latest`. |
| `--port <n>` | | The port your container listens on for HTTP. |
| `--no-port` | | A worker that serves no HTTP. |
| `--public` | | A hostname of its own; see [Make it public](#make-it-public). `--no-public` takes it away. |
| `--replicas <n>` | 1 | How many containers run. |
| `--memory <MB>` | 256 | Memory of each replica. |
| `--cpu <millicores>` | 250 | CPU guaranteed to and billed for each replica. |
| `--cpu-burst 1\|2\|4` | 2 | How far each replica may use idle cores beyond its CPU: never, up to twice or up to four times it. Your configured CPU is billed per hour at the price of the burst you choose; what a replica uses beyond it is not counted. |
| `--rollout overlap\|stopFirst` | overlap | How a deploy replaces containers; see [Images and rollouts](#images-and-rollouts). |
| `--site <site>` | | Where a single replica runs, one of `oup sites`. |
| `-- <command> <arg>…` | the image's | What the container runs instead of the image's entrypoint; see [Another command](#another-command). |
| `--no-command` | | Go back to the image's own entrypoint. |
| `--no-wait` | | Return before the Service is running. |

A new Service needs `--port` or `--no-port`. The dashboard's Project page
deploys Services too, from public images: it changes them, deploys again
what the tag points at now, and deletes them.

`oup service list` shows each Service with its state and, for a public
one, its URL. `oup service show api` prints one as JSON, with the
Secrets it names and its Variables.

## Images and rollouts

- Every deploy resolves the tag again and pins the digest it points at.
  Restarts and scaling run that same image, also when the tag has moved.
  To run what the tag points at now, deploy again.
- An image the registry does not have, or will not serve with your
  credentials, is refused at once and nothing changes.
- A rollout starts the new containers before it stops the old ones, all
  replicas at once: for a moment twice as many run, and hold twice the
  connections to your Database. A new
  container gets requests within a second of its port accepting
  connections, so open the port only when your app is ready to serve. One
  that does not open it within 5 minutes is restarted.
- A new worker replaces the old one once it has run for 5 seconds, so one
  that crashes at start leaves the old one running.
- An old container gets requests for 5 more seconds, then `SIGTERM`. Stop
  accepting new requests and finish the open ones: it is stopped for good
  120 seconds after the rollout began replacing it. A worker gets the same
  120 seconds to finish its work. A request whose body takes more than 60
  seconds to arrive is cut, rollout or not.
- During a rollout the old and the new version both serve, so a change to
  your Database must work with both.
- An app that must never run twice at once, such as a bot that polls one
  chat or a scheduler without a lock, can deploy with `--rollout stopFirst`:
  every old container stops before a new one starts, so each deploy costs
  seconds of downtime. If a server fails, its replacement can start while
  the old container may still be running; an app that must hold the
  guarantee there too needs its own lock, for example a Postgres advisory
  lock.
- A Service is `deploying` until its containers run what you last asked
  for, then `running`, or `degraded` when some of them do not.

### Private registries

```sh
printf %s "$REGISTRY_TOKEN" | oup service deploy api --image ghcr.io/acme/api:v3 --port 8080 --registry-user acme --registry-password-stdin
```

The password comes from stdin. It is stored encrypted and never returned.
Credentials are sent to their own registry only; a new image at another
registry drops them.

## Replicas and Sites

- With two or more replicas, the Service is spread over both compute Sites.
- With one replica, it runs in the Home site of the Project's oldest
  Database, or in the Site you name, and restarts in the other Site when
  its own fails.
- There is no autoscaling and no scale to zero.

## Another command

What follows `--` replaces the image's entrypoint and its arguments:

```sh
oup service deploy worker --image ghcr.io/acme/api:v3 --no-port -- node dist/worker.js
```

It comes last, after every flag. No shell runs it: for pipes or `&&`, start
one (`-- sh -c '…'`). A later deploy without `--` keeps the command, and
`--no-command` goes back to the image's. The command is shown to everyone
who may read the Project, so pass credentials as
[Secrets](/docs/secrets/). The dashboard shows a command and does not
change it.

So one image can run as several Services, and a ready-made image that needs
arguments runs as it is, such as
[`cloudflared`](/docs/cloudflare-workers/).

## Environment

A container gets, as environment variables:

- the [Secrets](/docs/secrets/) its deploy names (`--secret NAME`) and its
  Variables (`--env NAME=value`, `--env-file`); a Secret it does not name
  is not there
- `DATABASE_URL` and `DATABASE_URL_<NAME>` for the
  [Databases](/docs/databases/#connect) its deploy names (`--database
  main`); a Database it does not name is not there
- `DATABASE_READ_URL` and `DATABASE_READ_URL_<NAME>` for their standbys,
  read-only

Changing a Secret that it names, or the Databases it names, restarts the
Service with the new values.

## Run a Job before each deploy

A Service can name one [Job](/docs/jobs/) as its pre-deploy Job. The
platform runs it and waits for it before each rollout of the Service, so a
schema migration has finished before the new version starts.

```sh
oup job deploy migrate --image ghcr.io/acme/api:v3 -- node dist/migrate.js
oup service deploy api --image ghcr.io/acme/api:v3 --pre-deploy migrate
```

- Deploy the Job first, so its run uses the new image.
- `oup service deploy` waits for the run, then for the rollout.
- When the run fails or hits the Job's timeout, nothing is rolled out. The
  Service keeps running what it ran before, its state is
  `pre-deploy-failed`, and `oup` exits 1 and names the run, whose output
  `oup job logs migrate <run>` shows. The next deploy runs the Job again.
- Every change of the Service runs it, a new number of replicas too.
- While a run is waited for, or after one failed, nothing else restarts
  the Service either, such as a changed Secret.
- A Job that a Service names this way cannot be deleted. Take it off with
  `--no-pre-deploy`.

## Workers

A Service without a port is a worker, such as a consumer of a queue in
Postgres:

```sh
oup service deploy worker --image ghcr.io/acme/api:v3 --no-port
```

A worker cannot be the target of a Route.

## Limits

| What | Limit |
| --- | --- |
| Memory | What you configured. A container that needs more memory is restarted, and the Project shows an [alert](/docs/alerts/). |
| CPU | What you configured is guaranteed and billed; a container also uses idle cores of its server up to its CPU burst (1×, 2× or 4× its CPU). |
| Disk | 2 GiB of scratch space per container, gone with the container. |
| Network | 300 Mbit/s per container in each direction, less while its server's uplink is nearly full. |
| Outgoing connections | The internet, the Project's Databases, its other Services at their [private addresses](#call-another-service-of-the-project) and its Buckets at their public hostnames. Nothing else inside the platform, and no other private addresses. |

## Make it public

```sh
oup service deploy web --image ghcr.io/acme/web:v3 --port 3000 --public
```

A public Service gets a hostname of its own,
`<service>-<random>.openupstream.app`, with a certificate: every path there
goes to this Service. `oup` prints it, `oup service list` shows it, and
the dashboard has a Public box for it. Use it when two Services of one
Project each need a whole hostname, such as two frontends.

- A worker cannot be public, and a public Service keeps its port.
- `--no-public` takes the hostname away. Made public again, the Service
  gets a new one.
- A new hostname is served within 30 seconds.
- The hostname goes with the Service: deleting the Service deletes it.
- A Service is private unless you say so.

## Call another Service of the Project

Every Service with a port has a private address inside its Project:
`http://<name>:<port>`. An `api` on port 8080 is `http://api:8080` for
the Project's other Services and its Jobs, whether or not it is public.

```sh
oup service deploy api --image ghcr.io/acme/api:v3 --port 8080
oup service deploy web --image ghcr.io/acme/web:v3 --port 3000 --public \
    --env API_URL=http://api:8080
```

Here only `web` is on the internet; `api` is reached by `web` alone.
`oup service show` and the dashboard show a Service's private address.

- The name works only inside the Project. Other Projects, also of the
  same Account, and the internet cannot reach it.
- It is plain HTTP on the Service's port, straight to its containers and
  spread over its replicas: no certificate, and not counted as egress.
- Every Service and Job of the Project can call it, so an API that only
  some of them may use still checks who is calling.
- A worker has no port and so no private address.
- The name is known before the Service exists, and it is the same in
  every Project, so the same deploy script works for staging and
  production.
- A Service cannot be named `function-runner`, `garage-web` or
  `database-tunnel`, or start with `svc-` or `db-`: the platform uses
  those names itself.

## Serve it at a Domain

A Route sends a path prefix of a Domain to the Service; see
[Domains and Routes](/docs/domains/). The Service gets the request with
its path as it came, prefix included. A Service can be public and served
by Routes at the same time.

## Delete

```sh
oup service delete api
```

A Service that a Route still serves cannot be deleted; delete the Route
first. Its own hostname, if it is public, goes with it.
