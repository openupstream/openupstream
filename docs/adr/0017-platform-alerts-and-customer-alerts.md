# ADR-0017: Platform alerts and customer alerts

Date: 2026-11-30
Status: accepted

Designed on 2026-11-30 with the maintainer. Decision 198 in
`ARCHITECTURE.md` indexes it and Build order 15 builds it; nothing is
built yet. It narrows the line "Logs and alerting as a product" in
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
| `ServiceOutOfMemory` | A Service's or Job's pod was OOM-killed at its memory limit in the last 15 minutes | Give it more memory, or find what holds it |
| `ServiceMemoryNearLimit` | A Service's pod's working set (gVisor's sandbox included, as the sizing pass reads it) is above 90% of its memory limit for 15 minutes | Give it more memory before it is killed |
| `ServiceDiskNearLimit` | A Service's or Job's pod uses more than 80% of its 2 GiB of `ephemeral-storage` (decision 121: writable layer, logs and emptyDirs, as the kubelet counts it for eviction) for 10 minutes | Keep files in a Bucket or Database, log less; at 2 GiB the pod is evicted |
| `ServiceRestarting` | A Service's container restarted more than 3 times in 15 minutes, unless `ServiceOutOfMemory` fires for the same pod (`unless on (namespace, pod)`), so a container killed for its memory even once in that window is reported as that | Read its logs (the previous container's) |
| `PostgresServerStorageAtMaximum` | A Postgres server's fullest volume is above 90% and its storage will not grow: at its `maxStorageGb`, `autoGrow: false`, or the Account has a Hold | Raise the maximum, turn auto-grow on, settle the Hold, or delete data; at 100% Postgres stops writing |

`PostgresServerStorageAtMaximum` needs to know why growth stopped,
which only the control plane knows: its growth pass (decision 111)
serves `openupstream_postgres_server_storage_growth_blocked{namespace,
cluster, reason="maximum|auto-grow-off|hold"}` (`cluster` is the
server's CloudNativePG Cluster), and `DatabaseVolumeFull` leaves out
those servers' volumes, so a volume at 95% is the customer's when they
stopped its growth and ours otherwise. The alert is one per server, shown
on the server's card, not once per Database on it (decision 196).

The metrics the Service rules read must exist for gVisor pods before the
rules are written: memory is read at the pod's cgroup (decision 193's
sizing pass does the same), and whether kube-state-metrics reports
`OOMKilled` when the host's cgroup kills a gVisor sandbox, or only exit
code 137, is checked first; with only the exit code the rule matches
that.

Not customer alerts, although they concern a customer's Resource:

- A Database's memory. Postgres's working set counts its page cache, so
  "near the limit" says nothing, and an OOM-killed instance is
  `DatabaseInstanceDown`, ours: we promised the Database stays up.
- A Service evicted or killed because its node ran out of memory. That
  is the overcommit of decision 193, ours, alerted on by
  `NodeMemoryAbove80Percent` before it happens. `ServiceOutOfMemory`
  counts only kills at the container's own limit.

### Where the customer sees them

- `GET /v1/projects/{id}/alerts`: the control plane reads
  `ALERTS{alertstate="firing", owner="customer", namespace=<the
  Project's>}` from the platform's Prometheus (`PROMETHEUS_URL`, as the
  usage route does), maps each `pod` to its Resource through the pods it
  lists for usage (decision 124) and each `cluster` to its Postgres
  server, and returns `{name, resource: {kind,
  id, name}, severity, summary, fix, since}`, `since` from
  `ALERTS_FOR_STATE`. A pod that is gone leaves the Resource empty. Who
  may read the Project's usage may read its alerts; a Member with grants
  only sees those of the Postgres servers of the Databases granted. Without Prometheus the route
  answers `{alerts: [], available: false}`. The SDK gets `listAlerts`,
  the CLI `oup alerts [--json]`.
- The dashboard's Project page gets an "Alerts" section, after
  "Overview", with the number firing in the menu; the Overview names
  them and a Resource's row is marked while one of its alerts fires. It
  is read every 30 s while the page is in front, like the usage.

Nothing is mailed to the customer. Mail to the Account's owners, and
alerts the customer defines, are later decisions.

## Consequences

- Each condition has one owner and reaches only them. Our mail keeps to
  what we can fix; the customer learns why their Service restarts
  instead of reading a count.
- Rules live in two files, and every new rule needs an owner. A rule
  that should be split by cause and is not wakes the wrong party.
- Customer alerts exist only while they fire: no history, nothing kept
  after they resolve. `ServiceOutOfMemory` disappears 15 minutes after
  the last kill; the instance's restart count stays. A customer who does
  not open the Project misses it.
- They depend on Prometheus, as usage, metering and auto-grow already
  do: none on an install without it, and none while a dev cluster's
  only Prometheus (decision 190) is in a dark Site.
- Prometheus evaluates the customer rules for every container of every
  Project. The series of `ALERTS` grow with what fires, not with the
  number of containers; the per-container metrics the rules read are
  mostly scraped already (`container_memory_working_set_bytes`,
  `container_spec_memory_limit_bytes`, kube-state-metrics' restart and
  last-terminated reason). The pod's `ephemeral-storage` use is the
  kubelet's (its stats summary), which Prometheus does not scrape today;
  if no scraped metric matches it for gVisor pods, the rule falls back to
  the eviction itself (`kube_pod_status_reason{reason="Evicted"}`), which
  warns after the fact.
- The control plane serves one more metric and one more route, each
  with a Prometheus query per page load (every 30 s while in front).
- `docs/scope.md` no longer says "no alerting" outright: the customer
  gets fixed alerts on their own Resources, still no alerting product
  (no rules of their own, no notification channels, no history).
