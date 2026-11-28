# Node maintenance: one node out and back

**Draft, not yet run.** Written before the first run (decision 160); fill
in what the first run finds, with its date, and remove this note.

Takes one node out of service, does the work and puts it back: a k3s
upgrade, operating system updates and a reboot, a hardware repair. The
other nodes carry the load meanwhile (ARCHITECTURE.md, "Sites and failure
handling"). Nodes are never reinstalled for this; a new operating system
release is the exception, and even then it is done one node at a time like
this.

What customers notice, if the steps are followed:

| What runs on the node | What happens |
| --- | --- |
| A Service with two or more replicas | nothing; its PodDisruptionBudget lets one pod go at a time |
| A Service with one replica | nothing; step 4 starts its replacement before the old pod stops |
| A Database's primary | step 4 switches it over to the standby in the other Site with its Pooler paused: clients wait about 10 s, no write fails |
| A Database's standby | the Database runs without a standby until the node is back: its volume is on the node |
| Traefik | nothing, once step 2 took the node out of DNS |
| Garage | nothing; every object has copies in the two other Sites |
| A run of a Job | step 4 waits for it to end; a drain would stop it, and a run is never retried |

Today each Site has one node, so taking a node out takes its Site out: a
planned version of the failover test, with the moves done before instead
of after. The node of the non-compute Site has no DNS records, Services or
Databases: skip steps 2, 4 and 8 there.

## Rules

- **One node at a time.** Every node is a k3s server with an etcd member;
  three keep quorum with one out, not with two.
- Do not start while another node is down or a Database is not healthy.
- A single-node installation cannot do this without downtime: everything
  stops while k3s restarts.

## 1. Before

- All nodes `Ready`: `kubectl get nodes`.
- Every Database healthy, with 2 ready instances:
  `kubectl get clusters.postgresql.cnpg.io -A`.
- Every PodDisruptionBudget allows a disruption:
  `kubectl get pdb -A` (`ALLOWED DISRUPTIONS` at least 1). One at 0 blocks
  the drain later: find out why first (a pod not ready, a replacement still
  starting).
- A base backup of every Database from the last day:
  `kubectl get backups -A`.
- Your kubeconfig does not point at this node's API server.

## 2. Out of DNS

Each compute node has its own A records at bunny.net (`infra/dev-cluster/dns.sh`,
TTL 60 s), under two domains: the platform's hostname (`ingress.sh`) and the
customer domain's `*` and `*.s3` (`garage.sh`). Delete this node's records
under both, in the bunny.net dashboard or with its API, and wait two minutes, so browsers stop sending requests to the node's
Traefik. Otherwise they wait for the health check to drop the record (Open
question 2).

To fill in at the first run: the exact command. `dns.sh` writes a record
for every compute node, cordoned or not, so running it now would put the
record back.

## 3. Cordon

```bash
kubectl cordon <node>
```

Nothing new starts on the node from here on.

## 4. Move the work off the node

### Single-replica Services

A drain stops a Service's only pod before its replacement is ready. A
restart of its Deployment does it the other way round (maxSurge 1), and
since the node is cordoned the new pod starts elsewhere:

```bash
kubectl get pods -A -l openupstream.io/component=services --field-selector spec.nodeName=<node> \
  -o jsonpath='{range .items[*]}{.metadata.namespace} {.metadata.labels.openupstream\.io/service-id}{"\n"}{end}' |
  sort -u | while read -r ns id; do
    replicas=$(kubectl -n "$ns" get deployment "svc-$id" -o jsonpath='{.spec.replicas}')
    [[ $replicas == 1 ]] && kubectl -n "$ns" rollout restart deployment "svc-$id"
  done
```

Wait until these rollouts are done (`kubectl -n <ns> rollout status
deployment svc-<id>`). A Service set to stop first (decision 158) gets no
replacement: it is down for its restart, as on every deploy.

### Database primaries

A drain would make CloudNativePG switch a primary over by itself, but
nothing pauses its Pooler then, so writes fail for about 15 s (the restart
guard covers restarts only). Switch each primary on the node over by hand
instead, as in
[failover-test.md](failover-test.md#fail-back-to-the-home-site), with the
standby in the other Site as the target: pause the Pooler, switch over,
resume. The primaries on the node:

```bash
kubectl get pods -A -l cnpg.io/instanceRole=primary --field-selector spec.nodeName=<node> \
  -o custom-columns=NAMESPACE:.metadata.namespace,CLUSTER:.metadata.labels.cnpg\.io/cluster
```

### Runs of Jobs

A run is never retried (`backoffLimit: 0`), so one stopped by the drain is
lost until its next schedule. The node is cordoned, so no new run starts
there; wait for the running ones to end (at most their timeout, 24 h):

```bash
kubectl get pods -A -l openupstream.io/component=jobs --field-selector spec.nodeName=<node>,status.phase=Running
```

To fill in at the first run: whether to wait that long, or to tell the
customer and go on.

## 5. Drain

```bash
kubectl drain <node> --ignore-daemonsets --delete-emptydir-data --timeout=20m
```

- No primary is left on the node after step 4. One that is (a Database
  created meanwhile) is switched over by CloudNativePG before its pod goes
  (its own PodDisruptionBudgets), with failed writes for about 15 s.
- The standbys on this node, and Loki's and Prometheus's pods with local
  volumes, stay `Pending` until the node is back.
- If the drain hangs, `kubectl get pdb -A` shows which budget is at 0.

## 6. The work

- **k3s upgrade:** one minor version at a time, every node on the new
  version before the next minor. Replace the binary with the release's
  `k3s` and check it against the release's `sha256sum-amd64.txt`, then
  `systemctl restart k3s`. The flags stay in the systemd unit.
- **Operating system:** `apt-get update && apt-get upgrade`, then reboot.
- **gVisor:** `infra/gvisor/install.sh` runs before k3s starts (decision 90);
  a new pinned version is installed the same way.

To fill in at the first run: how long each took, and anything the node
needed afterwards.

## 7. Back

```bash
kubectl uncordon <node>
```

- The node is `Ready`, and its standbys have caught up: every Database has 2
  ready instances again.
- Put the node's records back into DNS, under both domains, as
  `ingress.sh` and `garage.sh` call `infra/dev-cluster/dns.sh`:
  `DNS_DOMAIN=<platform domain> ./dns.sh` and
  `DNS_DOMAIN=<customer domain> DNS_NAMES='* *.s3' ./dns.sh`.

## 8. Primaries back to their Home site

The switchovers in step 4 left primaries in the other Site, and nothing moves
them back by itself (Open question 11). Fail each one back as in
[failover-test.md](failover-test.md#fail-back-to-the-home-site): pause the
Pooler, switch over, then resume it.

Pods of other Deployments do not move back either; delete the ones in the
wrong Site and they are recreated in the right one, as in the failover
test's "Before".

## After

Next node, starting again at step 1. When the last one is done, update
this runbook with what the run found.
