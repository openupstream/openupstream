# Node maintenance: one node out and back

Takes one node out of service, does the work and puts it back: a k3s
upgrade, operating system updates and a reboot, a hardware repair. The
other nodes carry the load meanwhile (ARCHITECTURE.md, "Sites and failure
handling", decision 163). Nodes are never reinstalled for this; a new
operating system release is the exception, and even then it is done one
node at a time like this.

First run on the Incus dev cluster on 2026-11-28 (`infra/dev-cluster-incus`),
for compute node `oup-site-1`, steps 1–6 and 8–9, with a write through the
Pooler and an API call every second: no API call and no write failed
during the drain. Step 7 (the work itself) was not done: that run had no
shell on the VMs. To fill in at the next run: how long each kind of work
takes and anything the node needs afterwards.

What customers notice, if the steps are followed:

| What runs on the node | What happens |
| --- | --- |
| A Service with two or more replicas | nothing; its PodDisruptionBudget lets one pod go at a time (measured: one of two replicas down for a second) |
| A Service with one replica | nothing; step 5 starts its replacement before the old pod stops |
| A Database's primary | step 3 switches it over to the standby in the other Site with its Pooler paused: new connections wait about 5 s (a client whose connect timeout is shorter fails once) |
| A Database's standby | the Database runs without a standby until the node is back: its volume is on the node |
| Traefik | nothing, once step 2 took the node out of DNS |
| Garage | nothing; every object has copies in the two other Sites |
| A run of a Job | step 5 waits for it to end; a drain would stop it, and a run is never retried |

Today each Site has one node, so taking a node out takes its Site out: a
planned version of the failover test, with the moves done before instead
of after. The node of the non-compute Site has no DNS records, Services or
Databases: skip steps 2, 3, 5 and 9 there.

## Rules

- **One node at a time.** Every node is a k3s server with an etcd member;
  three keep quorum with one out, not with two.
- Do not start while another node is down or a Database is not healthy.
- A single-node installation cannot do this without downtime: everything
  stops while k3s restarts.
- **Switch the primaries over before the cordon (step 3 before 4).**
  CloudNativePG switches a primary over by itself as soon as its node is
  cordoned, without pausing the Pooler: on the first run writes failed for
  6 s.

## 1. Before

- All nodes `Ready`: `kubectl get nodes`.
- Every Database healthy, with 2 ready instances:
  `kubectl get clusters.postgresql.cnpg.io -A`.
- Every PodDisruptionBudget but CloudNativePG's allows a disruption:
  `kubectl get pdb -A` (`ALLOWED DISRUPTIONS` at least 1). The
  `db-<id>-primary` budgets are always at 0: they make CloudNativePG switch
  over before its primary goes. Any other at 0 blocks the drain later: find
  out why first (a pod not ready, a replacement still starting).
- A base backup of every Database from the last day:
  `kubectl get backups -A`.
- Your kubeconfig does not point at this node's API server: copy it and
  put another node's address into `server:`.

## 2. Out of DNS

Each compute node has its own A records at bunny.net (`infra/dev-cluster/dns.sh`,
TTL 60 s), under two domains: the platform's hostname (`ingress.sh`) and the
customer domain's `*` and `*.s3` (`garage.sh`). `dns.sh` leaves out a
node named in `DNS_WITHOUT`: it deletes that node's records once the
other node's are there, and refuses when no node would be left (decision
231). Run it in `infra/dev-cluster` for both domains, and for any further
host that points at the nodes (the website's, `docs/self-hosting.md`):

```bash
DNS_WITHOUT=<node> DNS_DOMAIN=<platform domain> ./dns.sh
```

```bash
DNS_WITHOUT=<node> DNS_DOMAIN=<customer domain> DNS_NAMES='* *.s3' ./dns.sh
```

From the cordon in step 4 until the uncordon `dns.sh` leaves the node out
by itself, so an install script run during the work does not put it back.
Run on a Hetzner dev cluster on 2026-12-01, without the maintenance
around it: with `DNS_WITHOUT` the node's record went and the other's
stayed, a plain run left the cordoned node out and put it back after the
uncordon, and naming the last node left was refused. The first run of
this runbook deleted the records by hand.

Then wait until the node's address is gone from the answers, so browsers
stop sending requests to its Traefik (otherwise they wait for the health
check to drop the record, Open question 2): on the first run the last
request reached it 55 s after the delete. Wait two minutes.

## 3. Primaries off the node

Switch each primary on the node over by hand, as in
[failover-test.md](failover-test.md#fail-back-to-the-home-site), with the
standby in the other Site as the target: pause the Pooler, switch over,
resume once the target is primary and ready (seconds; the first run's
writes waited about 5 s). The primaries on the node:

```bash
kubectl get pods -A -l cnpg.io/instanceRole=primary --field-selector spec.nodeName=<node> \
  -o custom-columns=NAMESPACE:.metadata.namespace,CLUSTER:.metadata.labels.cnpg\.io/cluster
```

## 4. Cordon

```bash
kubectl cordon <node>
```

Nothing new starts on the node from here on, Job runs included.

## 5. Move the rest of the work off the node

### Single-replica Services

A drain stops a Service's only pod before its replacement is ready. A
restart of its Deployment does it the other way round (new pods first), and
since the node is cordoned the new pod starts elsewhere (the first run's
single replica moved within a second):

```bash
kubectl get pods -A -l openupstream.io/component=services --field-selector spec.nodeName=<node> \
  -o jsonpath='{range .items[*]}{.metadata.namespace} {.metadata.labels.openupstream\.io/service-id}{"\n"}{end}' |
  sort -u | while read -r ns id; do
    replicas=$(kubectl -n "$ns" get deployment "svc-$id" -o jsonpath='{.spec.replicas}')
    [[ $replicas == 1 ]] && kubectl -n "$ns" rollout restart deployment "svc-$id"
  done
```

Wait until these rollouts are done (`kubectl -n <ns> rollout status
deployment svc-<id>`). A Service set to stop first (decision 161) gets no
replacement: it is down for its restart, as on every deploy.

### Runs of Jobs

A run is never retried (`backoffLimit: 0`), so one stopped by the drain is
lost until its next schedule. Wait for the running ones to end (at most
their timeout, 24 h):

```bash
kubectl get pods -A -l openupstream.io/component=jobs --field-selector spec.nodeName=<node>,status.phase=Running
```

Open: whether to wait that long, or to tell the customer and go on (the
first run had no Jobs).

## 6. Drain

```bash
kubectl drain <node> --ignore-daemonsets --delete-emptydir-data --timeout=20m
```

- On the first run it took 32 s.
- No primary is left on the node after step 3. One that is (a Database
  created meanwhile) is switched over by CloudNativePG before its pod goes,
  with failed writes for a few seconds.
- These stay `Pending` until the node is back, which is expected: the
  standbys, Garage, Loki, Prometheus and Alertmanager (local volumes or one
  per Site), each Database's second Pooler, the second CoreDNS and
  TopoLVM's controller (one per Site).
- If the drain hangs, `kubectl get pdb -A` shows which budget is at 0.

## 7. The work

- **k3s upgrade:** one minor version at a time, every node on the new
  version before the next minor. Replace the binary with the release's
  `k3s` and check it against the release's `sha256sum-amd64.txt`, then
  `systemctl restart k3s`. The flags stay in the systemd unit.
- **Operating system:** `apt-get update && apt-get upgrade`, then reboot.
- **gVisor:** `infra/gvisor/install.sh` runs before k3s starts (decision 90);
  a new pinned version is installed the same way.

## 8. Back

```bash
kubectl uncordon <node>
```

- The node is `Ready`, and its standbys have caught up: every Database has 2
  ready instances again (15 s after the uncordon on the first run).
- Put the node's records back into DNS, under every domain of step 2,
  with `infra/dev-cluster/dns.sh` as `ingress.sh` and `garage.sh` call
  it, now that the node is no longer cordoned:

```bash
DNS_DOMAIN=<platform domain> ./dns.sh
```

```bash
DNS_DOMAIN=<customer domain> DNS_NAMES='* *.s3' ./dns.sh
```

## 9. Everything back in its Site

Nothing moves back by itself (Open question 11).

- **Primaries:** fail each one back to its Home site as in step 3, with
  the Pooler paused (the first run: writes waited 3–5 s per Database).
- **Deployments with two or more replicas** whose replacements started in
  the other Site now run there twice: the control plane, dashboard,
  madAuth, CloudNativePG's operator and customer Services. A rollout
  restart starts new pods first, spread over both Sites, then stops the
  old ones:

```bash
kubectl -n project-00000000-0000-4000-8000-000000000002 rollout restart deployment control-plane dashboard madauth
kubectl -n cnpg-system rollout restart deployment cnpg-controller-manager
kubectl get deployments -A -l openupstream.io/component=services \
  -o jsonpath='{range .items[?(@.spec.replicas>1)]}{.metadata.namespace} {.metadata.name}{"\n"}{end}' |
  while read -r ns name; do kubectl -n "$ns" rollout restart deployment "$name"; done
```

On the first run one API call answered 504 while these restarts ran at
once; two more rollouts of the control plane and madAuth under 5 calls a
second (587 calls) had no failure. Open: the cause.

## After

Next node, starting again at step 1. Fill in this runbook with what each
run finds.
