---
title: Secrets
description: Store values encrypted per Project, name them on the Services and Jobs that read them, and give each its plain settings as Variables.
---

A Secret is a named value of a Project, stored encrypted. A Service or Job
gets it as an environment variable when its deploy names it, and only
then; so does a [Front Function](/docs/front-functions/#secrets-and-variables). What is not secret (a URL, a log level, a Bucket's name) is a
Variable of the Service or Job itself.

## Set a Secret

```sh
printf %s "$STRIPE_KEY" | oup secret set STRIPE_KEY
```

The value comes from stdin, never from an argument, which shells keep in
their history. Without a pipe, `oup secret set` asks for it and does not
echo what you type. One trailing line break is dropped.

Setting a Secret hands it to nobody yet. Name it on the Services and Jobs
that read it.

## Name it on a Service or Job

```sh
oup service deploy api --image ghcr.io/acme/api:v3 --port 8080 \
  --secret STRIPE_KEY --secret SESSION_KEY \
  --env LOG_LEVEL=info --env-file production.env
```

- `--secret NAME`: the container gets the Secret `NAME` as the environment
  variable `NAME`. The Secret must exist.
- `--env NAME=value`: a Variable.
- `--env-file <path>`: Variables from a file with one `NAME=value` per
  line. Empty lines and lines starting with `#` are skipped, `export ` in
  front of a name is dropped and a value in a pair of quotes loses them.
  Nothing else is read into a value. `--env` wins over a file.

`oup job deploy` takes the same flags.

These flags state the whole list. On a Service that exists, the
`--secret` flags you give replace the Secrets it named, and `--env` with
`--env-file` replace its Variables; `oup` prints each name that goes.
`--no-secrets` and `--no-env` empty a list. A deploy without any of these
flags leaves both lists as they are.

To change one entry and keep the rest:

```sh
oup service deploy api --image ghcr.io/acme/api:v3 --add-secret MAIL_KEY --set-env LOG_LEVEL=debug
oup service deploy api --image ghcr.io/acme/api:v3 --remove-secret OLD_KEY --unset-env FEATURE_X
```

`oup service show api` and `oup job show nightly` list both, Variables
with their values.

The dashboard's forms for a Service or Job show the Project's Secrets as
boxes to tick and its Variables as rows of a name and a value. A
Secret's value is never typed into the page: set it with
`oup secret set`. The dashboard lists the Secrets with the time each was
set and who names it, and deletes them.

## Secret or Variable

| | Secret | Variable |
| --- | --- | --- |
| Belongs to | the Project; named by any number of Services and Jobs | one Service or Job |
| Value | never shown again, not by `oup` and not by the API | shown to everyone who may read the Project |
| Stored | encrypted | as plain text |
| For | passwords, API keys, tokens | URLs, names, switches |

A name is one of the two for a Service or Job, not both.

## List and delete

```sh
oup secret list
oup secret delete STRIPE_KEY
```

`oup secret list` shows each name with the Services, Jobs and Functions that name it,
or `unused`. A Secret that one of them names cannot be deleted: take it
out of their lists first.

## What a container gets

- Its Variables, the Secrets its deploy names, and what the platform sets:
  the [Database](/docs/databases/) URLs, and with a grant on a
  [Key](/docs/keys/) `OUP_KEYS_URL` and `OUP_KEYS_TOKEN_FILE`. Nothing
  else: a Secret of the Project that it does not name is not there.
- Changing a Secret restarts the Services that name it with the new
  value, and no other. A Run of a Job reads its Secrets when it starts.
- `DATABASE_URL`, `DATABASE_READ_URL` and their `_<NAME>` forms are set by
  the platform for the Project's Databases and win over a Secret or
  Variable of the same name. `oup service show` lists such a name under
  `overridden`.
- A Run started with `oup job run --env NAME=value` gets that value over
  the Job's own.

## Limits

- A name is an environment variable name, and does not start with `OUP_`,
  which is the platform's.
- A Secret's value is at most 64 KiB, and the values one Service or Job
  names together at most 512 KiB. A Project has at most 1000 Secrets.
- A Service or Job names at most 256 Secrets and has at most 256
  Variables; a Variable's value is at most 32 KiB, and its Variables
  together 256 KiB.

## How they are stored

Each value is encrypted with a key of its Project (AES-256-GCM), and those
keys are encrypted with a key the platform keeps apart from its database.
