---
title: Alerts
description: What only you can fix on your Project's Resources, such as a Service running out of memory, and what to change.
---

openupstream watches your Project's Resources for problems that only you
can fix: a Service given too little memory, a Service that keeps
crashing, a Postgres server that reached the storage maximum you set. Each one shows as an alert in the Project, with what to change.
Problems on the platform's side (a node, a Site, a Database that should
be up) are ours: we are alerted and fix them, and you see no alert for
them.

In the dashboard, open the Project: its menu counts the alerts under
"Alerts", in red while any fires, and the Overview names the Resources
they are about. From the command line:

```sh
oup alerts
oup alerts --json
```

```
WARNING  ServiceOutOfMemory  Service api, instance 6856855659-swlxn  since 2026-11-30 14:05 UTC
    A replica of this Service ran out of memory and was restarted
    Fix: Give the Service more memory, or find what holds it. ...
```

## The alerts

| Alert | When | What to do |
| --- | --- | --- |
| `ServiceOutOfMemory` | A replica was stopped for using all its memory; shown until you change the Service (a deploy or more memory) | Give the Service more memory (`oup service deploy <name> --image <ref> --memory <MB>`, or in the dashboard), or find what holds it |
| `ServiceMemoryNearLimit` | A replica has used over 90% of its memory for 15 minutes | Give it more memory before it runs out |
| `ServiceRestarting` | A replica restarted several times (about 3 or more) in 15 minutes | Read its logs (`oup service logs <name>`); lines marked `previous` are from before the crash |
| `JobRunOutOfMemory` | The Job's latest run was stopped for using all its memory; shown until a later run ends otherwise (at most 24 hours) | Give the Job more memory, or have a run hold less at once |
| `ServiceDiskNearLimit` | A replica has used over 80% of its 2 GiB of disk (its own filesystem and its logs) for 10 minutes | Keep files in a Bucket or Database, and log less. At 2 GiB the replica is replaced by a new one, and what it wrote is gone |
| `JobRunDiskNearLimit` | A run has used over 80% of its 2 GiB of disk | The same; at 2 GiB the run is stopped and fails |
| `PostgresServerStorageAtMaximum` | A Postgres server's storage is over 90% full and will not grow by itself: it is at the maximum you set, automatic growth is off, or the Account is on hold | Raise the maximum, turn automatic growth on, or settle the hold; or give it more storage yourself, or delete data. At 100% Postgres stops writing |

Files a Service or Job writes to `/tmp` are kept in its memory, so they
count against its memory too. Keep data you need in a Database or a
Bucket.

## What alerts are not

- Nothing is sent: no mail, no webhook. Look in the Project, or run
  `oup alerts` from your own monitoring.
- The list is fixed; you cannot add alerts of your own.
- An alert shows only while its condition holds; what happened stays as
  an event (below).

## What happened

Every time a replica or a run of yours stops unexpectedly, openupstream
records it as an event and keeps it for 30 days, also after the alert has
cleared and after the Service or Job is deleted: it ran out of memory,
its process crashed (or, for a Service, exited at all), or it was evicted
(for example above its 2 GiB of disk). The dashboard lists the newest
under the alerts; from the command line:

```sh
oup events
oup events --service api --limit 20
```

Each event has its time, the instance, what happened (`out_of_memory`,
`crashed`, `exited` or `evicted`), the exit code and Kubernetes' message.
`--job <name>` shows one Job's, `--limit` up to 500 (100 by default),
and `--json` what the API answers.

## Through the API

`GET /v1/projects/{id}/alerts` answers the alerts firing now, and
`GET /v1/projects/{id}/events` what happened, newest first (`?limit=` and
`?resource=<id>` for one Service or Job). In the
[SDK](/docs/reference/sdk/) they are `listAlerts` and `listEvents`. Ask
for them from your own monitoring to be told when one fires.
