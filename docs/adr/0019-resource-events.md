# ADR-0019: Events: what happened to a Service or a Job

Date: 2026-11-30
Status: accepted

Decided on 2026-11-30 with the maintainer. Decision 203 in
`ARCHITECTURE.md` indexes it. It changes ADR-0017 (decision 199) in two
places: the out-of-memory alerts no longer disappear after a fixed time,
and something is now kept once an alert clears, which narrows the scope
line on alerting again.

## Context

ADR-0017 made customer alerts exist only while they fire.
`ServiceOutOfMemory` disappeared an hour after the last stop and
`JobRunOutOfMemory` with the run's pod after 24 hours. The maintainer
pointed out that a Service stopped for its memory usually needs a code
fix (or more memory), so the alert should not go away by itself, and
that what happened should be readable afterwards.

Kubernetes keeps little: a container's last stop only until its next one,
its own Events for an hour, and nothing once the pod is gone. A deploy
replaces every pod.

How others keep it: Render lists a service's events (deploys, instance
failures such as running out of memory) on its Events page; Fly.io shows
each Machine's events, an OOM kill among them; Heroku shows R14 and R15
memory errors in the app's metrics and logs. Kubernetes' own Events are
not that: they expire after an hour.

## Decision

**The out-of-memory alerts last until the Resource changes.**
`ServiceOutOfMemory` fires while a running replica's last stop was
`OOMKilled`, with no time window: a deploy or a memory change replaces
the pods and ends it, and so does a later stop for another reason (which
is `ServiceRestarting`'s). `JobRunOutOfMemory` fires while the Job's
newest kept run was stopped for its memory, until a later run ends
otherwise or the run's pod goes after 24 hours.

**Events.** A control-plane pass, every 30 s on one replica (advisory
lock 7_310_012), lists the pods of every Project's Resources (the label
`openupstream.io/project-id`, with the `list` on pods the control plane
already has) and records in `resource_events` each stop of a Service's
or a run's container it has not recorded yet, and each eviction:

| Kind | When |
| --- | --- |
| `out_of_memory` | Stopped at its memory limit (`OOMKilled`) |
| `crashed` | Exited with a code other than 0: a Service restarted, a run failed |
| `exited` | A Service's process exited with 0: it is restarted all the same |
| `evicted` | The kubelet removed the pod, e.g. above its 2 GiB of disk, with the kubelet's message |

A run that ends with 0 is a run that succeeded, not an event. A pod
being deleted is left out: a deploy or a scale-down stops it. So is a
container the kubelet lost rather than saw end, with the reason `Unknown`
(its node or sandbox restarted, exit 255) or `ContainerStatusUnknown`
(gone when the kubelet looked): its process did not stop by itself, and a
node's restart is the platform's to handle, not a crash of the customer's
code. An event is
unique by pod, container and the time of the stop, so seeing it again
records nothing. Events are kept 30 days, also after the Resource is
deleted, and go with their Project.

`GET /v1/projects/{id}/events` (`?limit=` up to 500, 100 by default;
`?resource=` one Service or Job) returns them newest first, each with
its Resource (its name null once deleted), instance, kind, exit code, a
summary in words and Kubernetes' message. SDK `listEvents` (0.16.0),
`oup events [--service | --job] [--limit] [--json]` (0.10.0), and the
dashboard's Alerts section lists the newest 50 under the firing alerts.

Only Services and Jobs: a Database's restarts are the platform's to
handle (ADR-0017), and its state shows them.

## Consequences

- An out-of-memory alert stays until the customer acts, and a stop stays
  readable for 30 days after.
- One more table and one more pass, which lists every Project's pods
  every 30 s (one list call; the capacity page already lists all pods).
- Between two passes a crash-looping container can stop more than once;
  Kubernetes keeps only the last stop, so the events can count fewer
  stops than happened. The usage's restart count stays exact. A stop of a
  pod that is deleted within 30 s (a run's pod goes after 24 hours, so
  only a pod deleted at once) is not seen.
- The time of an eviction is read from the pod's Ready condition, which
  turns false when the kubelet stops it; the pod's status has no end time
  of its own.
- A single out-of-memory stop from weeks ago keeps its alert until the
  next deploy; a pod replaced for another reason (a node drained) ends
  it without a fix. The event stays either way.
- `docs/scope.md` keeps "no alerting as a product": still no rules of
  the customer's own and nothing sent, but 30 days of events are kept.
