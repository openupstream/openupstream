# ADR-0013: A container gets the Secrets and Variables its definition names

Date: 2026-11-29
Status: accepted

Designed on 2026-11-29. Step 1 (control plane, operators, sdk) is built;
`oup` and the dashboard follow. One deviation: `project-secrets` is still
written until the release after, not deleted once no pod reads it
(`ARCHITECTURE.md`, Secrets). Decision 170 in `ARCHITECTURE.md`
indexes it. It replaces decision 91's "every Service of the Project gets
all of them".

## Context

A Secret belongs to its Project, and every Service and Job of the Project
gets every Secret in its environment: the control plane renders them all
into one Kubernetes Secret, `project-secrets`, which every pod reads with
`envFrom` (decision 91). Decision 91 named the alternative, "per-Service
selection of Secrets", and left it for later.

Porting ProjectMatch showed what the shared environment costs
(2026-11-28 and 29):

- Its scraper signs in to job listing sites with accounts of its own. As a
  Secret, their passwords also reach the internet-facing API, the sign-in
  service and the site server, none of which needs them.
- The reverse is worse. The scraper drives a browser without its own
  sandbox against third-party pages, and its container holds the sign-in
  service's signing key, the mail and AI keys and the bucket keys. A page
  that takes over the browser reads them all.
- Changing one Secret restarts every Service of the Project. Setting the
  port's settings one by one restarted them all each time.
- A Service takes no settings but Secrets, so the port stored about 50
  plain settings (URLs, bucket names, sender addresses) as Secrets, which
  the API then never shows again, and built three images that differ only
  in their start command.

Keys (decision 168) already work the other way: a grant names the one
Service or Job that may use a Key.

How others do it (docs read 2026-11-29):

| | Secrets reach a workload | Plain settings | A change |
| --- | --- | --- | --- |
| [Cloud Run](https://docs.cloud.google.com/run/docs/configuring/services/secrets) | referenced per service, as a variable or a volume; nothing is injected project-wide | [per service](https://docs.cloud.google.com/run/docs/configuring/services/environment-variables), at most 1000 variables of 32 KB, reserved names refused | a new revision |
| [Amazon ECS](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/specifying-sensitive-data.html) | the container definition's `secrets`, apart from its plain environment | the container definition | running tasks keep the old value until a new deployment |
| [Render](https://render.com/docs/configure-environment-variables) | per service; an environment group is linked to the services that should have it | the same variables | a deploy of the linked services |
| [Railway](https://docs.railway.com/guides/variables) | per service; a shared variable must be shared to each service, where it becomes a reference | the same variables | staged, then deployed |
| [Fly.io](https://docs.fly.io/apps/secrets) | per app, on every Machine of the app | | each Machine restarts |
| [Heroku](https://devcenter.heroku.com/articles/config-vars) | per app; secrets and settings are not told apart, 64 KB per app | the same | the app restarts |
| [Supabase Edge Functions](https://supabase.com/docs/guides/functions/secrets) | set on the project; no per-function setting is described | | read at once |

An app at Fly.io and Heroku is one service, so only Supabase's functions
share secrets the way openupstream's Services do today.

Three shapes were weighed with the maintainer:

1. Keep project-wide Secrets and let one be limited to named Services.
   Nothing breaks, and the default stays what leaked above.
2. Scoped by default, with a flag that makes a Secret project-wide on
   purpose. Two ways for a value to reach a container, one of which
   changes by itself whenever a Service is added.
3. No project-wide injection: a Service's or Job's definition names what
   it reads. One rule, and the definition says everything a container
   can see.

The maintainer chose 3, with the binding on the Service or Job and not on
the Secret: the question asked in practice is what a container can see,
not where a value goes.

## Decision

### 1. The environment is part of the definition (decision 170)

A Service and a Job each get two fields:

- **`secrets`**: the names of Secrets of its Project that it reads. Each
  becomes an environment variable of that name.
- **`variables`**: plain settings, names with values, for what is not
  secret: a URL, a bucket's name, a log level, a feature switch. The API,
  `oup` and the dashboard show them.

A container's environment is then exactly: its `variables`, its `secrets`,
and what the platform sets (`DATABASE_URL…`, `DATABASE_READ_URL…`,
`OUP_DATABASE_PASSWORD_…` by decision 97, `OUP_KEYS_URL` and
`OUP_KEYS_TOKEN_FILE` by decision 168). A Secret that no definition names
reaches no container. There is no project-wide option.

Rules:

- A name is an environment variable name. One name is in `secrets` or in
  `variables` of a definition, not in both (400).
- Names starting with `OUP_` are the platform's and are refused in both
  (400). `DATABASE_URL`, `DATABASE_READ_URL` and their `_<NAME>` forms
  stay allowed, since a Project without a Database of ours may keep its
  own database's URL under that name; where the platform sets the same
  name, the platform's value wins as today (decision 97), and `oup service
  show` and the API mark the entry as overridden instead of leaving it to
  be found out.
- At most 256 `secrets` and 256 `variables` per definition; a variable's
  value at most 32 KiB, a definition's variables together at most 256 KiB.
  A Secret's value stays at most 64 KiB, and the values a definition names
  together at most 512 KiB, since they share one Kubernetes Secret. The
  Project-wide limit of 512 KiB goes: nothing holds all of a Project's
  values any more.
- A definition may only name a Secret that exists: creating or changing a
  Service or Job with an unknown name is refused (409, naming it), so a
  missing value is found at deploy and not when the container starts.
- A Secret that a definition names cannot be deleted (409, naming the
  Services and Jobs), as a Bucket that a Route serves cannot.
- A run of a Job may still add variables of its own (`oup job run --env`,
  decision 95); they win over the Job's `secrets` and `variables`
  for that run, and names starting with `OUP_` are refused there too.

### 2. API, CLI and dashboard

- `POST` and `PATCH` of `…/services` and `…/jobs` take `secrets:
  string[]` and `variables: {NAME: value}`. In a `PATCH` each replaces the
  whole list or map; left out, it stays as it is. Both are returned with
  the Service or Job.
- `oup service deploy` and `oup job deploy` take `--secret NAME` and `--env
  NAME=value`, each any number of times, and `--env-file <path>` for
  variables as `NAME=value` lines. For an existing Service or Job the
  flags given replace that list; none given leaves it. `--no-secrets` and
  `--no-env` empty one. Replacing a list is how a deploy script states the
  whole environment, and by hand it is an easy way to drop the other 20
  names: so `oup` prints every name a deploy removes, and single entries
  are changed with `--add-secret NAME`, `--remove-secret NAME`,
  `--set-env NAME=value` and `--unset-env NAME`, which leave the rest. `oup service show` and `oup job show` list both,
  variables with their values.
- `GET …/secrets` and `oup secret list` say for each Secret which
  Services and Jobs name it, and so which ones restart when it changes. A
  Secret that none names is marked unused.
- The dashboard's Service and Job forms get the Project's Secrets as a
  list to tick and the variables as name and value fields. A variable is
  not a credential, so it may be typed there; a Secret's value still
  cannot (decision 129).
- Functions (decision 159, ADR-0010) follow the same rule when their API
  is built: a Function names the Secrets it reads. ADR-0010's "Environment
  is the Project's Secrets, as for a Service" then means this.

### 3. How it reaches a pod

- The control plane, which alone holds the key-encryption key, writes one
  Kubernetes Secret per Service and per Job, `svc-<id>-env` and
  `job-<id>-env`, with the values of the Secrets that definition names:
  after a change of a named Secret or of the list, and in its 30 s pass.
  The pod reads it with `envFrom` and waits for it to exist, as it waits
  for `project-secrets` today. A definition that names no Secret gets no
  Kubernetes Secret and no `envFrom`, so its pods wait for nothing. The
  control plane deletes a definition's Kubernetes Secret when the Service
  or Job is deleted and when its list becomes empty, in the request and
  again in its pass, so no value stays in the namespace for something
  that no longer reads it. `project-secrets` is no longer written and is
  deleted once no pod reads it.
- The operators render `variables` into the pod's `env`, before the
  platform's own entries, which so keep winning.
- Each row carries a version of its own named Secrets in place of the
  Project's `secretsVersion`. It changes when one of them or the list
  does, and it is on the pod template, so **changing a Secret restarts
  only the Services that name it**. A Job's runs read their values when
  they start, as before.
- `secrets` and `variables` are part of the spec version: a Service is
  `deploying` until its pods run with the new environment.
- The control plane already creates, patches and deletes Secrets in
  Project namespaces. The operators need nothing new.

### 4. Existing Projects

The only installation with Secrets in use is the Incus dev cluster, and
there the one Project `projectmatch-test`. No customer has to change
anything, so there is no compatibility mode.

- The schema migration gives every existing Service and Job the names of
  all Secrets its Project has then, as its `secrets`. Each container's
  environment is the same after the update as before, and nothing stops.
  The migration applies no limit and no name rule: a list longer than 256
  or with an `OUP_` name is kept as it is, keeps working, and can only be
  changed to one that follows the rules. `projectmatch-test` has about 50
  Secrets and no such name.
- The update is safe in the order the install runs it (control plane, then
  operators): the new control plane writes the per-definition Secrets and
  keeps writing `project-secrets` while a Deployment or CronJob of the
  Project still reads it; the new operators switch each pod template over;
  the control plane then deletes `project-secrets`.
- ProjectMatch's install is then narrowed in its own repository: its
  deploy script gives each Service and Job the Secrets it reads and moves
  its plain settings to variables. That is where the scraper's logins stop
  reaching the API, and the other keys stop reaching the scraper.
- The demo apps' instructions (`examples/README.md`) name their Secrets
  on the deploy.

## Consequences

- Decision 91's delivery ("every Service of the Project gets all of
  them", one `project-secrets`) is replaced. Its other half stays: the
  control plane writes the Kubernetes Secrets itself, and its API for a
  Secret's value does not change.
- A breaking change of the API's behaviour: a Service created without
  `secrets` gets none. `oup` and the SDK change with it, so they are
  released together with the control plane that has it.
- More to type: a Service with many settings needs many flags or an
  `--env-file`. A file that describes a whole Project's Services, Jobs and
  their environments would remove that; it is Open question 35, not part
  of this.
- A Secret and its use are two steps now: `oup secret set`, then a deploy
  that names it. Setting a Secret alone changes nothing that runs until a
  definition names it.
- What this does not limit: every Service and Job still gets every
  Database's URL with the owning role (decision 97), and a Project's pods
  still reach each other. Naming the Databases a definition uses, with a
  role, is Open question 36.
- Variables are stored in plain text in the control plane's Database and
  shown to every Member who may read the Project. The docs say what
  belongs in a Secret.
- The platform Project is not affected: the control plane and madAuth
  read Kubernetes Secrets the install writes, not Project Secrets.
