# ADR-0017: Platform alerts and customer alerts

Date: 2026-11-30
Status: accepted

Since [ADR-0019](0019-resource-events.md) (decision 203) the
out-of-memory alerts last until the Resource changes instead of an hour
or the run pod's 24 hours, and what happened to a Service or a Job is
kept 30 days as events: "nothing kept once an alert clears" below no
longer holds.

Since decision 266 one thing is mailed to customers after all: an
Account's owners are told when its sending of Mail is paused and when that
is lifted. It is no alert of Prometheus's but the control plane's own
e-mail, as for an expiring Account token (decision 214).

Designed on 2026-11-30 with the maintainer. Decision 199 in
`ARCHITECTURE.md` indexes it and Build order 15 builds it: steps 1
(measuring what a gVisor pod reports), 2 (the Service and Job alerts,
the API and `oup alerts`), 3 (a Postgres server's storage that will
not grow), 4 (disk, through the CPU agent) and 5 (the dashboard's Alerts
section) are built. It narrows the line "Logs and alerting as a product" in
`docs/scope.md`: still nothing a customer defines and nothing sent, but
the Project shows a fixed set of alerts on its own Resources.

## Context

Every alert today goes to the platform's operators
(`infra/monitoring/rules.yaml` and kube-prometheus-stack's defaults,
mailed through SES, decision 107). Most of them are ours to fix: a node
past 80% of its memory (`NodeMemoryAbove80Percent`, decision 193), a
Site without its labels, a Database without its standby, Garage
unhealthy, a certificate not renewed.

Some conditions are not ours to fix, and are handled badly either way:

- A Service killed for its memory limit. Since decision 193 a Service's
  memory limit is the memory the customer configured and pays for, and
  its request follows its measured use. A container that reaches the
  limit is OOM-killed and restarted; only the customer can give it more
  memory or fix the leak. Nobody is told: the platform does not alert on
  customers' workloads ("a customer's crashing Service is not ours to be
  woken for") and the customer sees only a restart count on the Project
  page (decision 124), without a reason.
- A Service filling its 2 GiB of container filesystem and logs
  (decision 121): the kubelet evicts the pod at the limit. Same silence.
- A Postgres server whose storage stopped growing because the customer
  set a maximum, turned auto-grow off or the Account has a Hold
  (decision 111; since decision 189 these settings are the server's,
  shared by its Databases). `DatabaseVolumeFull` mails us, and we cannot do anything about
  it without overriding the customer's own limit.

The same symptom can have either owner. A Service whose container is
OOM-killed at its own limit is the customer's; a Service killed because
the node ran out of memory while its request was lowered (decision 193)
is ours. A Database volume at 95% is ours when auto-grow should have
grown it and did not, and the customer's when their maximum stopped it.

How others split it: AWS's Health Dashboard shows
[service health and "your account health"](https://docs.aws.amazon.com/health/latest/ug/aws-health-dashboard-status.html)
apart; Heroku shows memory-quota errors
([R14](https://devcenter.heroku.com/articles/error-codes#r14-memory-quota-exceeded))
on the app's metrics and offers
[threshold alerting](https://devcenter.heroku.com/articles/metrics#threshold-alerting)
by mail; DigitalOcean App Platform lets the customer
[define alert policies](https://docs.digitalocean.com/products/app-platform/how-to/create-alerts/).

## Decision

### Two kinds of alerts

- A **platform alert** is one the platform's operators fix: nodes, Sites,
  the platform's own components and Certificates, and the availability
  of a customer's Database (instance down, standby missing, replication
  lag, WAL archiving, a resize the API accepted and the cluster did not
  carry out, a volume auto-grow should have grown). It is mailed to the
  alert address, as today. Example: `NodeMemoryAbove80Percent`.
- A **customer alert** is one only the customer can fix: by giving a
  Resource more memory or storage, raising a maximum, paying (a Hold), or
  changing their code. It never mails us and is shown in the customer's
  Project. Example: a Service OOM-killed at its configured memory.

The test is who has to act. When one symptom can have either owner, it
is two rules, one per cause, and the platform's rule excludes the
customer's case, so each condition reaches exactly one owner.

### Rules and routing

- Every rule in `rules.yaml` gets the label `owner: platform`.
  kube-prometheus-stack's default rules have no `owner` label and stay
  platform alerts.
- Customer rules go in `infra/monitoring/customer-rules.yaml`, a second
  PrometheusRule (`openupstream-customer`), each with `owner: customer`,
  limited to Project namespaces (`project-.*`, not the platform
  Project's). They keep the labels that name what fired (`namespace`,
  and `pod` and `container`, or the Database's `cluster`), a `summary` in
  the customer's words and a `fix` annotation that says what to change
  in the dashboard or `oup`: no `kubectl`, no node names, nothing about
  other Projects.
- Alertmanager's first route sends `owner = "customer"` to the `"null"`
  receiver, so customer alerts never reach the alert address.

### The first customer alerts

Fixed, the same for everyone, not configurable:

| Alert | Fires when | Fix it names |
| --- | --- | --- |
| `ServiceOutOfMemory` | A Service's container was stopped for its memory limit (`OOMKilled`) in the last hour | Give it more memory, or find what holds it; files in `/tmp` count as memory |
| `ServiceMemoryNearLimit` | A Service's pod's working set is above 90% of its pod's memory limit for 15 minutes, both read at the pod's cgroup with gVisor's overhead | Give it more memory before it is stopped |
| `ServiceRestarting` | A Service's container restarted more than 3 times in 15 minutes, unless its last stop was `OOMKilled` (then it is `ServiceOutOfMemory`'s) | Read its logs, the previous run's included |
| `JobRunOutOfMemory` | A Job run's container was stopped for its memory limit; it fires while the run's pod is kept (24 hours, `FINISHED_RUN_TTL_SECONDS`) | Give the Job more memory, or have a run hold less at once |
| `ServiceDiskNearLimit` | A Service's pod uses more than 80% of its 2 GiB of `ephemeral-storage` (decision 121) for 10 minutes, read by the CPU agent from its node's kubelet (see "Measured"), against kube-state-metrics' limit | Keep files in a Bucket or Database, log less; at 2 GiB the pod is evicted and replaced by an empty one |
| `JobRunDiskNearLimit` | The same for a run's pod, for 2 minutes, as runs are often short | The same; at 2 GiB the run is stopped and fails |
| `PostgresServerStorageAtMaximum` | A Postgres server's fullest volume is above 90% and its storage will not grow: at its `maxStorageGb`, `autoGrow: false`, or the Account has a Hold | Raise the maximum, turn auto-grow on, settle the Hold, or delete data; at 100% Postgres stops writing |

`PostgresServerStorageAtMaximum` needs to know why growth stopped,
which only the control plane knows: on every scrape of its metrics port
it reads the live servers' rows and serves
`openupstream_postgres_server_storage_growth_blocked{namespace,
cluster, reason="auto-grow-off|maximum|hold"}` for each whose storage
will not grow for a reason of the customer's (`cluster` is the server's
CloudNativePG Cluster). Read from the rows, not set by the growth pass,
which runs on one replica behind a lock: both replicas answer the same,
and nothing stays behind when the lock moves. Only where storage grows by
itself (Prometheus, and volumes of their own); elsewhere nothing grows,
which is the installation's doing. `DatabaseVolumeFull` leaves out
those servers' volumes, so a volume at 95% is the customer's when they
stopped its growth and ours otherwise; the platform Project's own servers
are always ours, and without the control plane's metric every full volume
is ours again. The alert is one per server, shown on the server's card,
not once per Database on it (decision 196), and its fix names the
reason.

Each rule names its Resource itself: `resource_kind` as a rule label,
`resource_id` taken from the pod's name (`svc-<id>-…`, `job-<id>-…`) or
the Cluster's (`db-<id>`) with `label_replace`, so an alert still names
the Resource once its pod is gone, and the control plane needs no list of
pods to place it.

### Measured on the Incus dev cluster (2026-11-30)

Build order 15 step 1, with throwaway gVisor pods in a namespace of
their own and the cluster's Prometheus:

- Memory: cAdvisor reports a gVisor pod's memory on the pod's cgroup
  only; the app container's own `container_memory_working_set_bytes`
  reads 0. The pod's cgroup limit is the container's limit plus the
  RuntimeClass's overhead (1 GiB configured: 1088 MiB), so the rules
  compare the pod's working set with the pod's limit.
- Out of memory: a pod allocating 300 MB with a 128 MiB limit was
  reported by kube-state-metrics with reason `OOMKilled` (exit code 128)
  in `kube_pod_container_status_last_terminated_reason`, with a
  timestamp in `..._last_terminated_timestamp`; with `restartPolicy:
  Never`, as a Job run's pod, in `kube_pod_container_status_terminated_reason`.
  The host's cgroup counted no OOM kill (`memory.events` stayed 0): gVisor
  stops the process inside the sandbox at the container's limit. A kill
  for the node's memory would kill the whole sandbox from the host and
  is not reported as `OOMKilled`, which keeps the two owners apart. The
  stop comes at the pod's memory and its swap together, not at the
  configured memory: a pod of 256 MiB (request 64 MiB) allocated 376 MB
  before it was stopped, its swap (decision 193) taking the rest. So
  `ServiceMemoryNearLimit` at 90% of the pod's limit fires when the pod
  starts to swap, before it is stopped.
- Disk: a pod that wrote 300 MB to its root filesystem with a 100 MiB
  `ephemeral-storage` limit was evicted within a minute, as decision 121
  found. The same 300 MB written to `/tmp` was not: gVisor mounts `/tmp`
  as a tmpfs inside the sandbox, so it counted as memory (the pod's
  working set went to 340 MB) and the kubelet saw 36 KiB of disk.
- Prometheus has no metric for a gVisor pod's disk use: cAdvisor's
  `container_fs_usage_bytes` is missing for them, and the kubelet's
  stats summary, which the eviction reads, is not scraped. The CPU agent,
  already on every compute node, reads that summary from its own node's
  kubelet (`/stats/summary`, which needs `get` on `nodes/stats`, not the
  `nodes/proxy` that reaches every pod) and serves each pod's
  `openupstream_pod_ephemeral_storage_used_bytes` and its limit.

Not customer alerts, although they concern a customer's Resource:

- A Database's memory. Postgres's working set counts its page cache, so
  "near the limit" says nothing, and an OOM-killed instance is
  `DatabaseInstanceDown`, ours: we promised the Database stays up.
- A Service evicted or killed because its node ran out of memory. That
  is the overcommit of decision 193, ours, alerted on by
  `NodeMemoryAbove80Percent` before it happens. `ServiceOutOfMemory`
  counts only kills at the container's own limit.

### Where the customer sees them

- `GET /v1/projects/{id}/alerts`: the control plane reads the firing
  alerts from the platform's Prometheus's alerts API (`/api/v1/alerts`
  at `PROMETHEUS_URL`, as the usage route queries it), keeps those with
  `owner="customer"` in the Project's namespace, and returns
  `{checkedAt, available, alerts: [{name, resource: {kind, id, name},
  instance, severity, summary, fix, since}]}`, newest first. The alerts
  API, not the `ALERTS` series: only it has the rendered annotations
  (`summary`, `fix`) and when each began (`activeAt`). `name` is null
  for a Resource that is gone, `instance` the instance's name as the
  usage shows it. Who may read the Project's usage may read its alerts
  (Members with a role; a Member with grants only reads neither). Without
  Prometheus, or when it does not answer, `available` is false and the
  list empty. The SDK gets `listAlerts` (0.14.0), the CLI `oup alerts
  [--json]`.
- The dashboard's Project page gets an "Alerts" section, after
  "Overview", with the number firing in the menu; the Overview names
  them and a Resource's row is marked while one of its alerts fires. It
  is read with the rest of the page, every 10 s while the page is in
  front.

Nothing is mailed to the customer. Mail to the Account's owners, and
alerts the customer defines, are later decisions.

## Consequences

- Each condition has one owner and reaches only them. Our mail keeps to
  what we can fix; the customer learns why their Service restarts
  instead of reading a count.
- Rules live in two files, and every new rule needs an owner. A rule
  that should be split by cause and is not wakes the wrong party.
- Customer alerts exist only while they fire: no history, nothing kept
  after they resolve. `ServiceOutOfMemory` disappears an hour after the
  last kill, `JobRunOutOfMemory` with the run's pod after 24 hours; the
  instance's restart count stays. A customer who does not open the
  Project misses them.
- They depend on Prometheus, as usage, metering and auto-grow already
  do: none on an install without it, and none while a dev cluster's
  only Prometheus (decision 190) is in a dark Site.
- Prometheus evaluates the customer rules for every pod of every
  Project. The series of `ALERTS` grow with what fires, not with the
  number of pods; the memory, restart and termination series the rules
  read were scraped already. The disk rule needs the CPU agent to read
  its node's kubelet every 30 s and two series per pod more, and the
  agent `get` on `nodes/stats`, which shows every pod's resource use on
  the node but not their logs or a way into them.
- The control plane serves one more metric and one more route; the route
  reads Prometheus's whole list of active alerts on every call (every
  10 s while a Project's page is in front) and filters it, which stays small as
  long as few alerts fire across the installation.
- A file a Service writes to `/tmp` costs memory, not disk, under
  gVisor; the alerts' fix text says so.
- Tried end to end on the Incus dev cluster (2026-11-30, Build order 15
  in `ARCHITECTURE.md` has what was and was not provoked).
- `docs/scope.md` no longer says "no alerting" outright: the customer
  gets fixed alerts on their own Resources, still no alerting product
  (no rules of their own, no notification channels, no history).
