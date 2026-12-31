# operators

Kubernetes reconcilers written in TypeScript. They watch the control plane's
desired state and the cluster's actual state and close the gap.

Kept deliberately thin: every behaviour that CloudNativePG, cert-manager or
Traefik already implements is configured, not reimplemented.

## Layout

- `src/databases/manifests.ts`: a Database → its CloudNativePG `Cluster`,
  PgBouncer `Pooler`, Barman Cloud `ObjectStore` and `ScheduledBackup` (a
  development server, decision 201: one instance and Pooler, no archiving
  and no ScheduledBackup; `reconcile.ts` deletes those left from
  production), and a restored Database (a row with `restoring`) → the same with a Cluster that
  bootstraps from another Database's backups, until the restore is
  recorded as finished. The Cluster carries the callers' own roles
  (`managed.roles`, decision 126) with the grants of their level and the
  password from the Secret the control plane writes. The Cluster runs the
  DatabaseConfig's image of the server's Postgres major (`postgresImages`,
  decision 220); a newer major than the Cluster runs is CloudNativePG's
  upgrade, given a Barman `serverName` of its own (`<cluster>-pg<major>`)
  and no ScheduledBackup until it is done, so the new major's first base
  backup follows at once (decision 221). Pure functions;
  invalid input comes back as a list of errors.
- `src/databases/tunnel.ts`: a Project's database tunnel (decision 126,
  ADR-0005), applied with its namespace once a row names its tunnel host
  and only with `FORWARDER_IMAGE` and `TUNNEL_AUTH_URL` set: the forwarder
  Deployment and Service `database-tunnel` under gVisor, its egress policy
  (DNS and the Databases on 5432), a per-IP rate limit and a ForwardAuth
  Middleware to the control plane's tunnel check and an IngressRoute at `pg-<project id>.<customer
  domain>`. Never deleted by the operator.
- `src/forwarder/`: the forwarder, another entry point of the image
  (`node operators/dist/forwarder/main.js`): an HTTP server that upgrades
  `/databases/<id>/pooler` and `/databases/<id>/primary` to a WebSocket and
  copies its binary messages to and from that Database's Pooler or the
  Cluster's `-rw` Service in `NAMESPACE`.
- `src/databases/reconcile.ts`: one reconcile pass. `planDatabases` (pure)
  turns rows into the objects to apply: per Project its namespace, its
  NetworkPolicy, a copy of the backup credentials Secret and its database
  tunnel, then each Database's objects.
  `reconcileDatabases` applies them with server-side apply. It never deletes
  (ARCHITECTURE.md, decision 48).
- `src/routes/`: the Routes operator (ARCHITECTURE.md, decisions 84 and
  85). `planRoutes` (pure) turns the routing table into, per Project, its
  namespace and NetworkPolicy, an ExternalName Service to Garage's website endpoint and the
  shared Middlewares (compression, HSTS), and with a Route to a Service the
  ServersTransport `fail-fast` and the Middleware `retry-other-pod`, and
  with a Route to a Function an ExternalName Service `function-runner` to
  the Functions runner; per
  Route to a Bucket, a Middleware that sets the Host header to the Bucket's
  name and one that strips the prefix; per Function a Route targets, a
  Middleware `fn-<id>` that sets `x-oup-function` to its id (decision
  216), the path left as it came; per
  Domain and Resource, an IngressRoute (`domain-<id>-bucket-<id>`,
  `domain-<id>-svc-<id>`, `domain-<id>-fn-<id>`, so Traefik's metrics name the Resource for
  metering, decision 114), on the default certificate for a default Domain,
  on a Certificate of its own from `CLUSTER_ISSUER` (HTTP-01) for a custom
  domain. `reconcileRoutes`
  applies them and deletes the objects labelled
  `openupstream.io/component=routes` that are no longer wanted. A pass
  without the routing table applies and deletes nothing.
- `src/services/`: the Services operator (ARCHITECTURE.md, decision 93).
  `planServices` (pure) turns the Services into, per Project, its namespace,
  its NetworkPolicy and `service-egress` (DNS, the own namespace, Traefik's
  pods on their two ports and the internet only, decision 104, and the
  nodes on 80 and 443 only, decision 105); per Service, a Deployment
  `svc-<id>` with the image pinned by digest under the `gvisor`
  RuntimeClass and, unless it is a worker without a port, a readiness
  probe and a Kubernetes Service; with two or more replicas, a
  PodDisruptionBudget, so a drain stops one pod at a time (decision 160).
  `reconcileServices` applies them and deletes the objects labelled
  `openupstream.io/component=services` that are no longer wanted.
- `databaseEnv` (`src/kubernetes.ts`, decision 97): the environment both
  operators give a container for the Project's Databases,
  `DATABASE_URL_<NAME>` per Database and `DATABASE_URL` for the oldest,
  `DATABASE_READ_URL_<NAME>` and `DATABASE_READ_URL` for their standbys
  (decision 157),
  with the password from the Database's `db-<id>-app` Secret (written by
  the control plane, decision 156) through a `secretKeyRef`; no operator
  reads that Secret.
- `src/jobs/`: the Jobs operator (ARCHITECTURE.md, decision 95,
  ADR-0003). `planJobs` (pure) turns the Jobs into, per Project, its
  namespace, its NetworkPolicy and `job-egress` (the egress of a Service's
  pods); per Job, a CronJob `job-<id>`, suspended when the Job has no
  schedule, whose jobTemplate runs the image pinned by digest under gVisor
  once (`backoffLimit: 0`), stops it at the Job's timeout and keeps the
  finished run a day. It carries the Job's spec version, which the control
  plane checks before it copies the template into a One-off job.
  `reconcileJobs` applies them and deletes the CronJobs and NetworkPolicies
  labelled `openupstream.io/component=jobs` that are no longer wanted; their
  runs go with them, by Kubernetes' garbage collection.
- `src/functions/`: the Functions operator (ARCHITECTURE.md, "Functions";
  decisions 216 and 217). `runnerConfig` (pure) turns the Functions from
  `GET /internal/v1/functions`, the values of each one's Secret
  `fn-<id>-env` and the nodes' addresses into the runner's configuration
  (`function-runner/README.md`): per Function its component by digest and
  Project, which the runner fetches from the control plane's components
  port into `/components/<project id>/<hex>.wasm`, its limits and its
  `concurrency` (decision 227), its
  environment (the Secrets' values, a Variable winning over a Secret of
  the same name, as in a Service's container) and its origins (a Bucket
  through Garage's website endpoint with its name as Host, a Service at
  `svc-<id>.project-<id>.svc.cluster.local:<port>`). A Function whose
  Secret is not written yet waits for the next pass. The pass writes the
  Secret `function-runner-config` in `function-runner` only when its text
  changed, and applies the NetworkPolicies `function-runner-nodes` (the
  nodes on 80 and 443 only, decision 105) and, per Project whose Functions
  name a Service, `function-origins` (the runner's pods admitted to those
  Services' pods on their ports), pruning those labelled
  `openupstream.io/component=functions` that are no longer wanted. Nothing
  is applied without the Functions, the Nodes and every Secret read.
- `src/dns/`: the DNS operator (ARCHITECTURE.md, decisions 246, 256, 259 and 260;
  [ADR-0026](../docs/adr/0026-dns-hosting.md)), which touches nothing in
  Kubernetes. `reconcileDns` compares the rows of `GET
  /internal/v1/dns-zones` with every zone of the DNS provider's account,
  creates, updates and deletes records (`recordChanges`, pure), deletes
  the zones listed for removal, signs a zone or stops it (DNSSEC) and
  reports what became of each, with the key; a signed zone that nobody asked
  about stays signed. A zone is
  the installation's when its nameserver names are `DNS_NAMESERVERS` or
  below them, or while it has the marker record of a creation that is not
  finished; it touches no other, and logs one that no row knows under
  `unknown` and leaves it. `provider.ts` is the interface a provider
  implements, `bunny.ts` bunny.net's (`BUNNY_API_KEY`); how a platform
  record is answered is the provider's to say (`platformRecord`). A request that
  bunny.net refuses (400) marks the zone or record refused, with its
  reason; anything else is tried again on the next pass. The tests run
  against `src/testing/bunny.ts`, a server that behaves as bunny.net was
  seen to.
- `src/owned.ts`: the apply-then-prune pass the Routes, Services, Jobs and
  Functions operators share.
- `src/cpu-agent/`: the CPU agent (ARCHITECTURE.md, decision 115), the
  image's other entry point (`node operators/dist/cpu-agent/main.js`, a
  DaemonSet in `deploy/cpu-agent.yaml`): every pod's CPU total from its
  cgroup on the node, read every second and when its last process exits,
  served on :9101/metrics as `openupstream_pod_cpu_usage_seconds_total` and
  kept 15 minutes after the pod ended. `totals.ts` is the pure bookkeeping.
  Every 30 s it also reads its node's kubelet stats summary (`get` on
  `nodes/stats`, at `HOST_IP`:10250 with the cluster's CA) and serves each
  pod's disk use as `openupstream_pod_ephemeral_storage_used_bytes`, for
  the customer alerts on disk (decision 199, `disk.ts`).
- `src/bandwidth-agent/`: the bandwidth agent (ARCHITECTURE.md, decision
  122), another entry point (`node operators/dist/bandwidth-agent/main.js`,
  a DaemonSet in `deploy/bandwidth-agent.yaml`, on the node's network as
  root with NET_ADMIN): every second it reads the customer pods' token
  buckets with `tc` (the CNI's `bandwidth` plugin creates them from the
  pods' annotations), sets a new one's burst to a tenth of a second of its
  limit, and lowers all limits to the fair share while the node's uplink
  is above 80% of its speed. `shares.ts` is the pure arithmetic. The
  limits themselves (`POD_BANDWIDTH_MBIT`, `POD_DISK_LIMIT`) are in
  `src/kubernetes.ts`, which the Services and Jobs manifests use.
- `src/mail-sender/`: Mail's sender (ARCHITECTURE.md, "Mail"; decisions
  248, 249 and 258), another entry point
  (`node operators/dist/mail-sender/main.js`, one Deployment per sending
  pool from `deploy/mail-sender-deployment.yaml`): leases deliveries from
  the control plane, makes them and reports what became of each.
  `listener.ts` is its port for bounce notices and complaint reports and
  `report.ts` reads them (decision 265).
  `sender.ts` has the limits per destination, `mx.ts` which servers take a
  domain's mail, `smtp.ts` one connection, `answer.ts` what a refusal
  means. Its tests run it against SMTP servers on loopback.
- `src/mail-address-agent/`: the mail address agent (decision 257),
  another entry point, a DaemonSet in `deploy/mail-sender.yaml` on the
  node's network as root with NET_ADMIN: makes the sender's connections to
  port 25 leave from the node's mail address, leads port 25 of that
  address to the sender and tells the sender so. What
  it decides is in `address.ts`.
- `src/main.ts`: the image's entry point; `OPERATOR` (`databases`, the
  default, `routes`, `services`, `jobs`, `functions` or `dns`) picks which operator the process runs,
  each in its own Deployment with its own ServiceAccount.
- `src/databases/loop.ts`: the Databases operator's pass, and `runPasses`,
  the loop both use. A pass every 30 s with the rows from
  `src/control-plane.ts`, the client of the control plane's internal API,
  which authenticates with the projected ServiceAccount token (audience
  `openupstream-control-plane`) and rereads it every pass. A pass without
  rows applies nothing.
- `src/follow.ts`: the Databases, Services, Jobs, Functions and DNS operators' long-poll of their
  rows (decision 178): a change wakes the pass at once, so a deploy no
  longer waits for the interval; the pass every 30 s stays.
- `src/kube.ts`: the Kubernetes calls the operators make (server-side
  apply, read a Secret, list by label, delete) behind the `Kube` interface, implemented with
  `@kubernetes/client-node`. Tests use a fake.
- `src/kubernetes.ts`: what all operators share: the Project namespace
  (`project-<project id>`) with its NetworkPolicy `project-isolation`
  (ingress only from the Project's own pods, Traefik and CloudNativePG's
  operator; ARCHITECTURE.md, decision 89), which every operator applies
  identically under one field manager before anything goes into the
  namespace, labels, the Site zone label and the quorum-only taint, and
  the egress policy of customer pods (`customerEgressPolicy`).
- `src/nodes.ts` (decision 105): the Nodes' addresses, which the egress
  policy leaves out but for 80 and 443. The Services, Jobs and Functions passes list
  them every time and apply and delete nothing without them (no Nodes, a
  Node without an address, a failed listing), so the policies in place
  stay; `watchNodes` starts a pass at once when a Node joins, goes or
  changes its addresses (`wakeup` in `src/databases/loop.ts`). Their
  ClusterRoles allow `list` and `watch` on Nodes.
- `deploy/`: each operator's ServiceAccount, RBAC and Deployment. The image
  is built by `Dockerfile` (GitHub Actions pushes it to
  `ghcr.io/openupstream/operators`); `infra/dev-cluster/platform.sh` deploys
  it pinned by digest.
- `scripts/render-platform-recovery.ts` prints the platform Project's
  Databases as Clusters that keep their ids and start from a lost
  cluster's archive (`src/databases/recovery.ts`,
  docs/runbooks/recover-control-plane.md).
- `scripts/`: `render-database.ts` prints a Database's manifests as YAML
  (also for a restore, and with `--recover-from-cluster` for a server
  created again from a lost cluster's archive, decision 235); `reconcile-databases.ts` runs one pass against
  `$KUBECONFIG` with rows from a JSON file or the platform's own Database
  (`--platform`, for the bootstrap). Both are for the dev cluster and
  runbooks.
- `crds/`: the upstream CRDs, vendored at the versions we run. Their types are
  generated into `src/generated/` (not checked in) by `npm run generate`;
  build, typecheck and test run it first. See `crds/README.md`.
