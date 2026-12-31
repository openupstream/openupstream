# monitoring

The platform's own monitoring, in the namespace `monitoring`
(ARCHITECTURE.md, "Observability and customer logs"; decisions 106 and
107). `infra/dev-cluster/monitoring.sh` installs it; docs/self-hosting.md,
section 10, has what it needs outside the cluster.

| File | |
| --- | --- |
| `kube-prometheus-stack-values.yaml` | Prometheus and Alertmanager twice, in two different compute Sites, each with a PodDisruptionBudget (decision 160), Grafana, node-exporter on every node, kube-state-metrics; Alertmanager's routes: e-mail through SES, the `Watchdog` to healthchecks.io |
| `scrape.yaml` | PodMonitors for every Database's instances and Poolers, Garage, Traefik, cert-manager, the Functions runner's counters (decision 218) and the control plane's Site checks and Service deploy times (port `metrics`) |
| `dashboards/` | the platform's Grafana dashboards, one JSON file each; `monitoring.sh` makes each a ConfigMap labelled `grafana_dashboard: "1"`, which Grafana's sidecar loads. `service-deploys.json`: where customers' Service deploys spend their time, step by step (decision 177) |
| `scrape.yaml` (`cpu-agent`) | the CPU agent's per-pod CPU totals, which metering reads (decision 115) |
| `rules.yaml` | the platform's alerts (`owner: platform`, mailed) beyond the stack's defaults: Databases (their volumes filling or failing to grow, and a memory resize a node cannot carry out), Garage, certificates, Traefik, the Functions runner's memory guard refusing requests (`FunctionRunnerFull`, decision 227), Mail (its queue, its senders, blocklists, destinations that refuse us, paused Accounts, decision 266), and the nodes' Site labels (one alert per rule, from the control plane's Site checks, ADR-0008); `monitoring.sh` fills in `DATABASE_INSTANCES` (2, or 1 on a single-node dev cluster) |
| `customer-rules.yaml` | customer alerts (`owner: customer`, decision 199): what only the customer can fix on their Resources, never mailed; the control plane shows the firing ones in the Project. Each names its Resource (`resource_kind`, `resource_id`) and carries `summary` and `fix` in the customer's words |
| `loki-values.yaml` | Loki single-binary three times in three different Sites, a non-compute Site included (replication factor 3; once with factor 1 on a single-node dev cluster), its data in the Garage bucket `openupstream.platform-logs`, kept 14 days, and a PodDisruptionBudget, so a drain stops one at a time (decision 160) |
| `alloy-values.yaml` | Alloy on every node, shipping the logs of the platform's namespaces only |
| `ses-smtp-password.mjs` | derives the SES SMTP password from the send-only key, for Alertmanager |
| `no-logs-values.yaml` | laid over the stack's values with `PLATFORM_LOGS=off` (decision 190): no Loki data source in Grafana |

Customer workloads are not monitored as such: their logs are never
collected (decision 21), and the workload alerts cover the platform's
namespaces only. Their Databases are, through the NetworkPolicy
`database-metrics` the Databases operator applies in each Project: it lets
Prometheus's pods reach CloudNativePG's metrics ports, nothing else.

To add a component's metrics, add a PodMonitor or ServiceMonitor in any
namespace: Prometheus picks up all of them, not only this release's. A
new platform namespace goes into three lists that must stay equal: the
workload alerts' (`defaultRules.appNamespacesTarget`), the certificate
alerts' (`rules.yaml`) and Alloy's (`alloy-values.yaml`).

Every container here has a memory request at about what it used at its
peak, and most a limit of twice that (decision 185), so the scheduler counts
what monitoring really holds. Check them again when the platform grows:
the dashboard's "Sites & nodes" page marks a namespace that uses more than
it requests, and Prometheus's need grows with its series
(`prometheus_tsdb_head_series`; `topk(20, count by (__name__) ({__name__=~".+"}))` shows which metrics hold them). The scrapes drop the API server's metrics that come again through the kubelet on k3s and histograms nothing reads (decision 187). `values.test.mjs` holds the measured
peaks and checks that each request is at least its peak, at the path its
chart reads; change both together.
