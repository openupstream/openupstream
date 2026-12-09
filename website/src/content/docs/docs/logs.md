---
title: Logs
description: Read and follow what a Service's replicas, a Job's Runs and a Function's requests write. Logs are a live stream; nothing is stored.
---

A container's output on stdout and stderr is its log. openupstream shows it
as a live stream and stores nothing: what a container wrote before it was
replaced is gone.

## A Service

```sh
oup service logs api
oup service logs api --follow
```

- Without flags you get the last 100 lines of every replica, sorted by
  time. `--tail <n>` changes the number; `--tail 0` shows only new lines.
- Each line names its replica. Lines marked `previous` are what a
  container wrote before it crashed and restarted.
- `--follow` goes on with new lines, also from replicas a deploy starts,
  for up to an hour.
- `--timestamps` puts the time in front of each line.

## A Job

```sh
oup job logs nightly
oup job logs nightly <run> --follow
```

Without a Run, you get the newest one's output. `--follow` ends when the
Run has finished. Runs, and so their output, are kept for a day.

## A Function

```sh
oup function logs router
oup function logs router --follow
```

A [Front Function](/docs/front-functions/#logs) has a line per request,
with its HTTP status, its outcome, its wall time and its CPU time, followed by what the
request wrote on stdout and stderr (the first 64 KiB of each). `--tail`,
`--follow` and `--timestamps` work as for a Service; `--tail` counts the
Function's own lines.

## In the dashboard

On the Project page, "Logs" on a Service or a Run follows its output
live, with the newest 2000 lines, while it is open and the tab is in
front.

## After a crash

What a container wrote is gone once it has been replaced, but that it
stopped is not: every replica or Run that ran out of memory, crashed or
was evicted, and every exit of a Service's process, is kept as an event
for 30 days. See [Alerts](/docs/alerts/#what-happened).

## Limits

- A snapshot holds at most the newest 4 MiB of lines per container.
- An Account can follow about 10 streams at once.
- A container may write 2 GiB of logs and scratch files together.

## Keep logs

To keep logs, or to alert on them, send them from your application to a
service of your choice.
