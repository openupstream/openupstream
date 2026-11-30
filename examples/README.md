# examples

Demo apps that prove each build step end to end on the platform
(ARCHITECTURE.md, decisions 29, 30 and 99). Each is a folder with a
`server.ts` on plain `node:http`, with `pg` for a Database, the AWS SDK's
S3 client for a Bucket and `@openupstream/sdk/keys` for a Key, built into its own image by the Images workflow:

```bash
docker build -f examples/Dockerfile --build-arg APP=notes -t example-notes .
```

## notes

A Service with a Postgres Database: `ghcr.io/openupstream/example-notes`.
It reads `DATABASE_URL`, which a Service gets for the Database its deploy
names (decision 173), creates its table on start and serves:

| Route | |
| --- | --- |
| `GET /` | the newest 50 notes and a form |
| `POST /notes` | the form: `body`, then a redirect to `/` |
| `GET /api/notes` | the newest 50 notes as JSON |
| `POST /api/notes` | `{"body": "…"}` → 201 with the note; 400 for no text or no JSON, 413 over 8 KiB |
| `GET /healthz` | 200 while the process runs |
| `GET /readyz` | 200 while the database answers, else 503 |

A failing database is a 503 for its routes, never a crash, so the
acceptance test's writes during a Site failure show the gap and nothing
else. On the platform:

```bash
oup service deploy notes --image ghcr.io/openupstream/example-notes:main --port 8080 --database main:owner
```

with a Database in the Project and a Route from `/` to the Service.
Locally, against any Postgres:

```bash
DATABASE_URL=postgres://… npx tsx examples/notes/server.ts
```

## spa-api

A single-page app from a Bucket at `/` and its API, a Service at `/api` on
the same hostname, which keeps files in a second Bucket
(`ghcr.io/openupstream/example-spa-api`, decision 100). The app is plain
files in `spa-api/site`, no build step: a list with an upload form at `/`
and one file at `/files/<name>`, a deep link that only the Route's SPA
fallback can serve.

The API keeps the `/api` prefix, since a Route to a Service passes the path
on unchanged:

| Route | |
| --- | --- |
| `GET /api/files` | the first 100 files by name: `[{name, size, lastModified}]` |
| `PUT /api/files/{name}` | the body as the file, its `content-type` kept → 200; 400 for a bad name, 413 over 1 MiB |
| `GET /api/files/{name}` | the file as a download (`attachment`, CSP `sandbox`), also as `HEAD`; 404 if there is none |
| `DELETE /api/files/{name}` | 204 |
| `GET /healthz` | 200 while the process runs |
| `GET /readyz` | 200 while the Bucket answers, else 503 |

A name has 1 to 100 letters, digits, dots, dashes or underscores and does
not start with a dot, dash or underscore. Anyone who reaches the app may
upload and delete: it is a demo, with nothing to sign in to.

It reads the files Bucket's access from its environment, each value copied
from the `access` the API shows for the Bucket
(`GET /v1/projects/{id}/buckets/{id}`); only the key is a Secret:

| Name | from `access` | |
| --- | --- | --- |
| `BUCKET_ENDPOINT` | `endpoint`, `https://<bucket>.s3.<domain>` | Variable |
| `BUCKET_REGION` | `region` | Variable |
| `BUCKET_ACCESS_KEY_ID` | `accessKeyId` | Variable |
| `BUCKET_SECRET_ACCESS_KEY` | `secretAccessKey` | Secret |

On the platform, with two Buckets in the Project, one for the site and one
for the files:

```bash
printf %s "$SECRET_ACCESS_KEY" | oup secret set BUCKET_SECRET_ACCESS_KEY
oup service deploy spa-api --image ghcr.io/openupstream/example-spa-api:main --port 8080 \
  --secret BUCKET_SECRET_ACCESS_KEY \
  --env BUCKET_ENDPOINT=https://<bucket>.s3.<domain> --env BUCKET_REGION=<region> --env BUCKET_ACCESS_KEY_ID=<id>
oup site deploy examples/spa-api/site --bucket <site bucket>
```

then the Routes `/` to the site Bucket with `spaFallback: true` and `/api`
to the Service on the Project's Domain. Locally, against any S3 that
serves the Bucket at its own hostname:

```bash
BUCKET_ENDPOINT=http://uploads.s3.localhost:3900 BUCKET_REGION=garage \
BUCKET_ACCESS_KEY_ID=… BUCKET_SECRET_ACCESS_KEY=… npx tsx examples/spa-api/server.ts
```

## worker

A queue on the Project's Database, worked by a Service without a port and
fed and cleaned up by Jobs (`ghcr.io/openupstream/example-worker`, decision
102): step 4's Cron and One-off jobs and a worker Service (decision 98), on
`SELECT … FOR UPDATE SKIP LOCKED` (decision 8). It is also the example of
a role per container (decision 173): only the `migrate` Job is the
Database's owner, and it gives the worker and the other two Jobs the
rights each needs on the table and no others. One image, four commands:

| Command | Runs as | Does |
| --- | --- | --- |
| `node examples/dist/worker/migrate.js [<part>=<role>]…` | the worker's pre-deploy Job, as the Database's owner | creates the table and grants each named role its part's rights: `worker` select and update, `enqueue` select and insert, `cleanup` select and delete |
| the image's own (`worker/server.js`) | a Service with `--no-port`, any number of replicas | takes the oldest open task no other replica holds, stores the SHA-256 of its payload and its hostname as the worker, in one transaction; polls every second when the queue is empty |
| `node examples/dist/worker/enqueue.js [count]` | a One-off job | adds `count` tasks (1 to 10000, default 10) as a batch and waits until all are done, then exits 0 and logs the tasks done per worker |
| `node examples/dist/worker/cleanup.js [hours]` | a Cron job | deletes the tasks done more than `hours` ago (default 24), as a TTL would |

A task is taken and done in one transaction, so a worker stopped or
crashing midway leaves it open for the next. The Pooler runs in transaction
mode, which has no `LISTEN`, so the worker polls. Each reads
`DATABASE_URL` (decision 173); none but `migrate` creates anything, so a
worker started before the table exists logs and tries again. `WORK_MS`
(default 100) is how long a task takes, so the share of each replica
shows. On SIGTERM it finishes the task at hand and ends; while the
database is away, at start too, it logs and retries every 2 s. `enqueue`
waits until no task of its batch is open, so a `cleanup` meanwhile does
not keep it waiting.

On the platform, with a Database `main` in the Project:

```bash
oup job deploy migrate --image ghcr.io/openupstream/example-worker:main --database main:owner -- node examples/dist/worker/migrate.js worker=svc_worker enqueue=job_enqueue cleanup=job_cleanup
oup job deploy enqueue --image ghcr.io/openupstream/example-worker:main --timeout 600 --database main -- node examples/dist/worker/enqueue.js
oup job deploy cleanup --image ghcr.io/openupstream/example-worker:main --schedule '0 3 * * *' --database main -- node examples/dist/worker/cleanup.js
oup service deploy worker --image ghcr.io/openupstream/example-worker:main --no-port --replicas 2 --database main --pre-deploy migrate
oup job run enqueue -- 100
```

`--database main` gives a container a Postgres role of its own, named
after it (`svc_worker`, `job_enqueue`, `job_cleanup`), which can connect
and nothing else. The worker's deploy runs `migrate` first and starts its
replicas only once that succeeded, so they find the table and their
rights. The platform starts `migrate` only once the worker's own role is
there (decision 186); `migrate` itself waits up to a minute for the
other two, which belong to Jobs deployed on their own, and fails if one
never appears: deploy `enqueue` and `cleanup` before the worker, as
above. A later change to what a role may do is a
change to `migrate` and the next deploy of the worker.

`oup job run enqueue -- 100` exits 0 once both replicas have done all 100
tasks; without a worker, the Job's timeout fails the run.
`oup job run cleanup -- 0` deletes every done task at once. Locally,
against any Postgres, as one user:

```bash
DATABASE_URL=postgres://… npx tsx examples/worker/migrate.ts
DATABASE_URL=postgres://… npx tsx examples/worker/server.ts
DATABASE_URL=postgres://… npx tsx examples/worker/enqueue.ts 20
```

## functions/site-router

A Function (decision 159, [ADR-0010](../docs/adr/0010-functions.md)) in
Rust: ProjectMatch's CloudFront Function, which routes a prerendered site's
paths to its files, ported. The logic is `src/lib.rs`, a pure function with
its tests; the site's data comes from the environment variable `SITE_RULES`:

```json
{
  "routes": { "/": "/de/index.html", "/profile": "/index.html" },
  "redirects": { "/posts": "/posts/de" },
  "pages": { "/posts": ["de", "en"] },
  "hubs": ["/projekte"],
  "notFound": [{ "prefix": "/", "href": "/", "label": "Projectmatch" }]
}
```

A path with an extension is fetched from the origin `site` (the
Function's Bucket; `ORIGIN` names another) as it is; an app route from its
file; a published page or a one-segment path below a hub from
`<path>/index.html`; a trailing slash redirects to the path without it;
everything else is a real 404 page. It builds to a 333 KB component:

```bash
cargo build --release --target wasm32-wasip2
```

`function-runner/test.sh` builds it and runs it in the runner against a
stand-in Bucket. Not deployable with `oup` yet (Build order 8).

## keys

A Service that stores passwords it cannot read back, and a Job that can
(`ghcr.io/openupstream/example-keys`; ARCHITECTURE.md, "Keys"). The
Service encrypts with a Key of its Project through
`@openupstream/sdk/keys` and keeps the ciphertexts in the Project's
Database; the Job `reveal` runs the same image with another command and
decrypts them.

| Route | |
| --- | --- |
| `GET /` | a form |
| `POST /api/passwords` | `{"user": "…", "password": "…"}` → 201 with the user and which Key version encrypted it; the user is the context |
| `GET /api/passwords` | who has a password stored: `[{user, ciphertext, storedAt}]`, the ciphertext shortened to its Key and version |
| `POST /api/passwords/{user}/reveal` | asks the platform to decrypt it, which the platform refuses this Service: 403 with its message |
| `GET /healthz` | 200 while the process runs |

On the platform, in a Project with a Database:

```bash
oup key create demo
oup service deploy keys --image ghcr.io/openupstream/example-keys:main --port 8080 --database main:owner
oup job deploy reveal --image ghcr.io/openupstream/example-keys:main --database main:owner -- node examples/dist/keys/reveal.js
oup key grant demo --service keys --access encrypt
oup key grant demo --job reveal --access decrypt
oup route add / --service keys
```

Store a password on the page, then `oup job run reveal`: its log says for
each user that it could read the password (its length and first character,
not the password), and `oup key log demo` lists the Service's `encrypt`,
its refused `decrypt` and the Job's `decrypt`. A Variable
`KEY_NAME` names another Key than `demo` (`--env KEY_NAME=other` on both
deploys).

## memory-hog

A test image, not a demo: `ghcr.io/openupstream/example-memory-hog`. A
Service without a port that fills its memory, 16 MB a second, to provoke
the customer alerts on memory (decisions 199 and 203) on a dev cluster: a
Service runs its image's own command, so only an image that allocates by
itself can. Unset, it fills until it is stopped for its memory and is
restarted (`ServiceOutOfMemory`, and an `out_of_memory` event per stop);
`HOG_MB` fills that many MB and holds them (`ServiceMemoryNearLimit` when
near the Service's memory). `HOG_STEP_MB` and `HOG_INTERVAL_MS` set the
pace. `HOG_OOM_UNTIL` (a time): a process started before it fills without
end, one started after it holds `HOG_MB` (or nothing), so the Service is
stopped for its memory a few times and then runs, which shows the alert
staying until the Service changes.

```bash
oup service deploy hog --image ghcr.io/openupstream/example-memory-hog:main --no-port --memory 128
```
