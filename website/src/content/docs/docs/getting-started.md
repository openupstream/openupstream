---
title: Getting started
description: Install oup, create a Project, a Database and a Service, and serve it at the Project's default hostname.
---

This guide takes you from signing in to a Service that runs with a
Database. You need Node.js and a container image in a registry.

:::note
The hosted service is not open for sign-up yet. Until it is, the steps
work on an installation of your own: sign in with
`oup login --api https://<its platform domain>/api`.
:::

## Install oup and sign in

```sh
npm i -g @openupstream/cli
oup login
```

`oup login` opens a page in your browser to approve the sign-in. Over SSH,
`oup login --no-browser` prints a URL and a code to open on any device.

An Account needs a payment method before its first Database, Bucket or
Service. Projects themselves are free.

## Create a Project

```sh
oup project create shop --link
```

A Project holds everything that belongs together and is deleted together.
`--link` writes the Project's id to `.openupstream.json` in this directory,
so the commands below know which Project they act on, also from the
directories below it. The file holds no secret and may be committed.

`oup project list` shows your Projects and which one is linked here.
`oup link <project>` links this directory to another one, and
`--project <name>` names a Project for one command.

## Create a Database

```sh
oup pg create main --memory 512 --storage 10
```

The command waits until both instances are ready, the primary in
Falkenstein and the standby in the Frankfurt region.

## Deploy a Service

```sh
oup service deploy api --image ghcr.io/acme/api:v3 --port 8080 --database main:owner
```

The container finds the Database it names in the environment variable
`DATABASE_URL`. The command waits until the Service is running.

`main:owner` connects as the Database's owner, which is the quickest way
to start. `--database main` gives the Service a role of its own that can
do only what you grant it; see [Databases](/docs/databases/#connect).

## Add a Secret

```sh
printf %s "$STRIPE_KEY" | oup secret set STRIPE_KEY
```

The value comes from stdin, so it does not end up in your shell's history.
A Service gets a Secret when its deploy names it:

```sh
oup service deploy api --image ghcr.io/acme/api:v3 --add-secret STRIPE_KEY
```

The Service restarts with the new variable. Plain settings go in with
`--env NAME=value`; see [Secrets](/docs/secrets/).

## Serve it

Every Project has a default hostname,
`<project>-<random>.openupstream.app`, with a certificate. A Route sends a
path prefix of it to a Service or a Bucket:

```sh
oup route add / --service api
```

`oup domain list` shows the hostname. The dashboard's Project page and
the API add Routes too; see [Domains and Routes](/docs/domains/), also
for a domain of your own.

## Read its logs

```sh
oup service logs api --follow
```

## Next

- [Databases](/docs/databases/): connecting, resizing and restoring
- [Services](/docs/services/): replicas, private registries and workers
- [Static sites](/docs/static-sites/): a frontend next to the Service
- [Alerts](/docs/alerts/): what to change when a Service runs out of
  memory or keeps crashing
- [Accounts, Projects and Sites](/docs/concepts/): Members, their roles,
  and Account tokens for CI
