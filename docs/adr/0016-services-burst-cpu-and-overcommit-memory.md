# ADR-0016: Services burst into idle CPU and overcommit memory

Date: 2026-11-29
Status: accepted

Designed on 2026-11-29 with the maintainer. Decisions 192 (CPU bursting,
built), 193 (memory overcommit, built), 194 (CPU requests for Traefik
and the PgBouncers, built), 195 (CPU billed as configured, built) and 198
(the CPU burst as a choice, 2026-11-30, built) in `ARCHITECTURE.md` index
it. It settles Open question 23, changes decision
93 ("requests = limits") for CPU and for Services' memory,
and changes the goal "customers pay for what they consume" and decisions
114 and 115 for CPU. A first version had no CPU limit and kept measured
billing; it was revised the same day, before it merged (see "CPU").

## Context

Every Service's and Job's pod had requests equal to limits for CPU and
memory (decision 93). Two things followed:

- A Service never used an idle core. Its configured CPU was also its CFS
  quota, so a request that could have been answered in half the time on an
  idle node was throttled to the configured share. Databases have had no
  CPU limit since decision 151 and were the only customer pods that used
  idle cores.
- Memory is reserved in full, while the Services the maintainer looked at
  use half or less of what they configured. A node is full by requests
  long before it is full by use.

The customer asked whether a customer's Services could share one pool of
CPU and memory, and mentioned credit-based bursting as Azure's B-series
has it. Linux shares CPU and memory only between processes on one machine;
a customer's Services run as pods spread over two nodes, so a "pool per
customer" across nodes can only be a cap on the sum of what the Services
reserve (a ResourceQuota), with each pod bursting into what is free on its
own node, whoever's it is. Kubernetes' pod-level resources share a budget
between containers of one pod, not between pods.

How others do it:

- [Azure B-series](https://learn.microsoft.com/en-us/azure/virtual-machines/sizes/b-series-cpu-credit-model)
  and AWS's T instances: a baseline, credits earned below it and spent
  above it, throttled to the baseline when none are left.
  [Fly.io's shared CPUs](https://fly.io/docs/machines/cpu-performance)
  work the same way (6.25% baseline, up to 500 s of banked burst); its
  users report a balance reset by every deploy, so start-up is slow
  ([forum](https://community.fly.io/t/throttling-on-deploy/25407)). These
  providers bill a flat price per instance; credits keep a cheap instance
  from taking a whole core. We billed CPU as measured (decision 115), so a
  customer gains little from credits; they would mostly protect neighbours.
- Neon, Supabase and RDS size Postgres by a fixed CPU-to-memory ratio; our
  Databases do (decision 151), with no CPU limit.
- Kubernetes' [Vertical Pod Autoscaler](https://github.com/kubernetes/autoscaler/tree/master/vertical-pod-autoscaler)
  sets requests from measured use, with a wide margin at first that
  narrows as history grows (about 8 days to full confidence).
- Kubernetes' [LimitedSwap](https://kubernetes.io/docs/concepts/cluster-administration/swap-memory-management/)
  gives swap only to containers whose memory request is below their limit,
  in proportion to the request.

What was measured for Open question 23 on the dev cluster (2026-11-15,
k3s 1.36):

- CPU request of 500m and limit 1 CPU, three busy gVisor pods per compute
  Site: after one Site was powered off, its pods ran on the other within
  80 s, each at about two thirds of its throughput (six pods on four
  cores). With requests equal to limits they stayed Pending.
- Swap on one 8 GB node with an 8 GB swap file, `failSwapOn: false`,
  `swapBehavior: LimitedSwap`, pods with a request of 256 MiB and a limit
  of 1 GiB holding 600 MB:
  - The host swaps a gVisor sandbox's memory: `memory.reclaim` on the
    pod's cgroup moved 600 MB to swap in 1.4 s; reading it back took
    7.4 s, 50 ms once it was in memory again.
  - Kubernetes' swap limit does not hold under gVisor: a runc container
    got `memory.swap.max` in proportion to its request, a gVisor pod's
    memory is counted in the sandbox's cgroup, where the limit is `max`.
  - 14 such gVisor pods (8.4 GB on 7.7 GB, 2.9 GB in swap) all ran, with
    no OOM kill, eviction or `MemoryPressure`. Reading all their memory at
    once took 50–230 ms for those in memory and up to 14 s for those in
    swap.
  Not measured: the servers' NVMe, encrypted swap, Databases on the same
  node.

## Decision

### CPU (decision 192, built)

A Service's or Job's pod requests its configured CPU and has a CPU limit
of twice that (`CPU_BURST_FACTOR`). It is guaranteed its request when the
node is busy (the request is its cgroup's `cpu.weight`) and uses idle
cores up to the limit. Memory keeps request equal to limit, and the API,
`oup`, the dashboard form and the room checks stay as they are.

The request stays the configured CPU, not a share of memory as for
Databases (which would remove the `cpu` field and guarantee a 2-CPU,
512 MB Service only 125m) and not half of it (which would change what the
`cpu` field promises). No credits: a burst lasts as long as the node has
idle cores, up to the limit.

Why a cap of 2× and not no limit, as Databases have: under contention
both give the same share, since the weight comes from the request. They
differ when the node has idle cores:

- Speed varies between 1× and 2× of what a customer tried, not between 1×
  and the whole node, so a test on a quiet cluster does not promise what a
  full one cannot keep.
- A runaway loop or a crypto miner reaches 2× its CPU, not every idle core.
- Cores also share L3 cache, memory bandwidth, hyperthread siblings and
  boost clock; a Service spread over every idle core slows its neighbours,
  Databases during checkpoints included, even when each gets its time
  share.
- gVisor shows the container its limit, rounded up, as its number of
  cores, and Go and the JVM read the quota too, so thread pools size to
  about 2× the configured CPU, not 16.
- With CPU billed as configured (decision 195), bursts are free; without
  a cap they would be unlimited free CPU.

The cost: a burst beyond 2× is throttled by the CFS quota, so a burst of
threads can still stall at the end of its 100 ms period.

Tried on a throwaway Hetzner dev cluster (2026-11-29, k3s 1.36, `cpx32`
nodes with 4 vCPUs): three gVisor pods with a request of 250m spinning
four busy loops each on one node used 0.51 cores with a limit of 500m,
2.84 cores with no limit and 0.26 with a limit of 250m; gVisor showed
`nproc` 2 for the first and the last (2 is its least) and 4 without a
limit. Each sandbox with busybox held 22–23 MiB, with 2 or 4 CPUs alike,
so the RuntimeClass overhead of 64 MiB holds (not measured on the
16-thread servers). On the platform, a Job of 250m read 0.51 CPU in
`oup usage`; Traefik's pods requested 100m and every PgBouncer 25m, which
CloudNativePG merged into its own container.

### CPU billed as configured (decision 195, built)

Services and Jobs are billed `cpu_hours`: their pods' CPU request times
the time they run, read from kube-state-metrics as their memory is
(running Service pods minute by minute, Job runs to the second). A
Database's CPU follows its memory (decision 151) and is in the price of
its memory, its PgBouncers' 25m too, so a Database has no CPU event.
`cpu_seconds` events from before stay; the CPU agent keeps counting each
pod's CPU for the usage and capacity figures.

A requested core cannot be scheduled for anyone else, used or not. Under
measured billing an idle 2-CPU Service blocked two cores and paid for
almost none, and busy customers paid for it through the price per
CPU-second. Billing the reservation makes the bill computable before a
deploy, follows one rule for CPU and memory, and gives customers a reason
to right-size, which frees capacity. Fargate, Fly.io and GKE Autopilot
bill by request or reservation; Railway bills use, which pays off for a
platform that overcommits heavily, and openupstream reserves.

On the same cluster the first metered hour held, per Resource, `cpu_hours`
in the ratio of the requests to `memory_gb_hours` (two replicas of 500m
and 256 MiB: 0.1 against 0.05; a Job run of 250m and 256 MiB for 339 s:
0.0235 for both, although it used twice its CPU), no `cpu_seconds` event
and no CPU event for a Database.

### Memory (decision 193, built)

A Service's memory limit stays its configured memory, and is what it is
billed for. Its request, what the scheduler counts, follows measured use:

- A control-plane pass every 5 minutes reads each Service's peak memory
  use over all its pods (the pod cgroup's working set, gVisor's sandbox
  included) and sets its request to that peak × a margin, at least 64 MiB
  and at most the limit:
  - a new Service starts at its limit;
  - after 1 hour of history: peak × 2;
  - after 1 day: peak × 1.5;
  - after 7 days: peak of the last 7 days × 1.25.
  When use goes above the request, the next pass raises it. A change
  smaller than 10% is not made. The history belongs to the Service, not to
  a deploy; a new configured memory starts it again (`memory_sized_since`).
  The peak covers all its pods of the last 7 days, also those from before
  such a change: one query for all Services, and a peak it had before is
  not forgotten, while its margins start wide again. Without an answer from
  Prometheus nothing changes; a Service with no samples keeps what it has.
- The pass writes the request to the Service's row (`memory_request_mb`)
  and resizes its running pods in place (`pods/resize` on the container
  `app`; a request is bookkeeping for the scheduler and the kubelet, so no
  restart; the control plane's ClusterRole gets `patch` on it). A deploy
  copies it to `template_memory_request_mb` in the statement that stores
  the change, and the Services operator renders that one, so a sizing
  change never rolls a Service and the operator stays a function of the
  row. A pod that starts for another reason (a Site outage, a drain)
  starts at the request of the last deploy and is resized within 5
  minutes. Not chosen: the operator reading its live Deployment to keep the
  template's request (state of its own in a pure pass), and templates that
  always request the limit (pods moved in a Site outage would need their
  full limit to be scheduled, just when room is shortest).
- Jobs keep memory request equal to limit: a run is too short to measure
  before it ends.
- Room checks keep counting requests.
- An alert, `NodeMemoryAbove80Percent` (`infra/monitoring/rules.yaml`),
  fires when a node's used memory (total less available) stays above 80%
  for 10 minutes, before kube-prometheus-stack's own at 90%; the operator adds capacity or moves
  Services by hand. Nothing moves pods by itself: each Site has one compute
  node, so a move goes to the other Site, away from the Service's Database.
  The Kubernetes Descheduler (LowNodeUtilization from measured use) is for
  later, once a Site has several nodes.
- Compute nodes get encrypted swap of a quarter of their memory, set up
  by `infra/swap/setup.sh`: on a server one partition per NVMe disk,
  outside the RAID, at the same priority (8 GB each on 64 GB); on a dev
  cluster's VM, which has one disk, a swap file. dm-crypt encrypts each
  under a new random key at every boot. The kubelet runs with
  `failSwapOn: false` and `swapBehavior: NoSwap`: it tolerates swap on the
  node and gives no container any, so Databases and the other runc pods
  never swap. LimitedSwap was the first choice and was tried on the Incus
  dev cluster (2026-11-29): the kubelet refuses to resize a container it
  gave swap in place ("In-place resize of containers with swap is not
  supported"), and a Service's container becomes one the moment the
  sizing pass lowers its request below its limit. Its limits did not hold
  under gVisor anyway.
  - A quarter of the memory takes idle Services' cold pages and short
    peaks without letting a node sink so deep that it thrashes for long
    before anything fails; the earlier test used swap the size of memory,
    to see how far it goes.
  - Unmirrored partitions are the fastest and take nothing from the
    mirrored system part or the Databases' volume group. The cost: a dead
    disk takes the pages swapped to it, and the processes they belong to
    crash.
- The swap agent gives each gVisor pod its swap on its pod cgroup's
  `memory.swap.max`, the only swap a customer's pod gets: to its limit
  less its request, so a Service may swap out what it holds beyond what it
  was measured to need, never more than its configured memory in all. Not
  the kubelet's formula (request / node memory × swap size): with
  measured requests it would give the most idle Services, the ones swap is
  for, the least. The swap agent is a second container of the CPU agent's
  pod, running as root (the cgroup files are root's) with no capabilities
  and a read-only root filesystem; the CPU agent stays an unprivileged
  reader. Every 10 s it lists its node's running pods and writes where the
  value differs.
- Metering reads Services' and Jobs' memory from the pods' limits instead
  of their requests (built first, as step 2: the same amounts while
  request equals limit).

### Tried on the Incus dev cluster (2026-11-29)

Steps 3 and 4 on two compute VMs of 10 GB, from `main`, with swap files of
2.4 GB (a quarter of their memory):

- The pass lowered ProjectMatch's four Services on its first run, with
  about 11 hours of history (× 2): `api` 1024 to 264 MiB, `apply-worker`
  2048 to 401, `auth` 256 to 163, `site` 256 to 142. The memory the
  scheduler counts on the compute nodes fell from 4,842 and 6,832 MiB to
  4,259 and 4,801 MiB.
- Resizes in place under gVisor work: every pod took its new request with
  no restart. Two faults showed first:
  - Pods made before decision 192 still had CPU request equal to limit
    (Guaranteed); a resize may not change a pod's QoS class, so the API
    refused it (422) until their Services rolled with the 2× CPU limit.
  - With LimitedSwap the kubelet marked each resize Infeasible: "In-place
    resize of containers with swap is not supported". Hence `NoSwap`. A
    resize the kubelet marked Infeasible is not tried again until the
    pod's spec changes; with `NoSwap` that leaves only requests above the
    node's memory, which a request at or below its limit never is.
- With `NoSwap` the app container's cgroup has `memory.swap.max` 0 (it
  holds nothing under gVisor), the sandbox's is unlimited, and the pod's
  is the agent's (limit less request: 760 MiB for `api`). `memory.reclaim`
  of 50 MB on `site`'s pod moved 27.5 MB to swap; the pod kept serving.
- Giving every PgBouncer a CPU request (decision 194) changed the
  Poolers' pod template, and every Pooler's rollout hung: decision 197.

A node under real memory pressure with a Database on it was tried on
2026-11-30: swap carried a node at 84% used with full swap, and past
memory and swap the node froze. Figures and what changed in
[ADR-0020](0020-node-memory-under-pressure.md) (decision 204).

### CPU burst as a choice (decision 198, built)

Revises decision 192's fixed 2×: each Service and Job has a CPU burst,
`cpuBurst` 1, 2 (the default) or 4, and its pods' CPU limit is the
configured CPU times it. Each choice is billed as a unit of its own,
`cpu_hours_1x`, `cpu_hours_2x` and `cpu_hours_4x`, at €0.010, €0.012 and
€0.020 per configured core-hour, net. Metering bills a pod's CPU request
× the time it runs, never its use; it takes only the unit from the pod's
spec, its CPU limit over its request (the burst it was set to), and a pod
without both counts as 2×.

Why: billing the reservation is dearer than billing measured use for a
Service that idles. Railway charges about €0.024 per used core-hour
([pricing](https://docs.railway.com/reference/pricing/plans)), Scaleway's
Serverless Containers €0.036
([pricing](https://www.scaleway.com/en/pricing/serverless/)). For the same
performance a customer here reserves half their peak (bursts up to 2×), so
the price that matches Railway is 2 × average use × €0.024:

| Average use of the peak | Matches Railway at 2× | at 4× |
| --- | --- | --- |
| 10% | €0.005 | €0.010 |
| 20% (a typical web Service) | €0.010 | €0.019 |
| 30% | €0.014 | €0.029 |
| 50% | €0.024 | €0.048 |

Our cost is about €0.008 per reserved core-hour with every sellable core
reserved and €0.012 at 65% (the planned setup at about €160 a month, half
of each compute server kept for the other Site, CPU and memory each
carrying half the cost at the servers' 250m per GiB). So a price alone
cannot match measured billing for light Services; the burst factor is the
overcommit lever. 4× at €0.02 matches Railway at 20% average use with
about 1.7× over cost; 2× at €0.012 stays the default, about at cost; 1× at
€0.010 is for steady speed on an idle and a busy node and for Services
that run at their peak, and costs us the same as 2× (the scheduler counts
the request either way), so its discount is only a reason to choose it.
Fly.io sells shared and performance CPUs as products of their own
([pricing](https://fly.io/docs/about/pricing/)); a unit per choice does
the same and keeps one price per unit.

Tried on the Incus dev cluster (2026-11-30), deployed from `main`: a
Service of 250m and 128 MB created with `--cpu-burst 4` ran with a CPU
limit of 1 core, and gVisor showed it 2 cores (its least); `--cpu-burst 1`
rolled it to a limit of 250m, and `--cpu-burst 3` was refused by `oup`.
The deploy restarted none of ProjectMatch's pods, which stay at 2× and
keep their spec version. The first metered hour (11:00 UTC) held
`cpu_hours_4x` 0.004167 and `cpu_hours_1x` 0.0375 for the test Service
(its two pods, one after the other) and `cpu_hours_2x` for ProjectMatch's
four Services and its Job.

Costs: a 4× Service reaches four times its share on an idle node, with
the cache and memory-bandwidth interference and the larger core count in
gVisor that the 2× cap was meant to bound; bursts are best effort; the
margin moves to 4×, Postgres and storage. Memory prices are open
(Open question 46): a Database's memory also carries its standby and its
CPU, so it needs a higher price than a Service's.

## Consequences

- A Service or Job answers faster on an idle node, up to its CPU burst
  (twice its CPU by default, once or four times as chosen, decision 198),
  and pays for its configured CPU whether it uses it or not. How fast
  depends on its neighbours; only the configured CPU is promised.
- An idle Service pays for its CPU around the clock: a 250m hobby Service
  0.25 core-hours per hour. The price per core-hour must allow for that.
  Customers who configured much CPU and use little pay more than before.
- CPU billing still reads Prometheus (kube-state-metrics), as memory and
  egress do; a long Prometheus outage still loses revenue.
- gVisor shows the sandbox its CPU times its burst, rounded up and at least 2, as
  its cores, where it showed its configured share (also at least 2);
  thread pools sized by the core count grow accordingly. gVisor's own
  Sentry did not: a sandbox held 22–23 MiB with 2 or 4 CPUs on the dev
  cluster, within the RuntimeClass overhead of 64 MiB; the 16-thread
  servers are to be checked once ordered.
- A limit above the request moves Services and Jobs from the Guaranteed to the
  Burstable QoS class, where Databases already are (decision 151). With
  memory request equal to limit they are not evicted before others under
  memory pressure (the kubelet ranks by use above request). The kernel's
  OOM killer sees them differently: a Guaranteed pod had `oom_score_adj`
  -997, a Burstable one gets about 1000 − 1000 × memory request / node
  memory (about 996 for 256 MiB on 64 GB), so when a whole node runs out
  of memory before the kubelet acts, small Services are killed first,
  before Databases and platform pods with larger requests.
- Pods that request no CPU (the BestEffort class: Traefik, the Databases'
  PgBouncer Poolers, decision 157) had only Databases to compete with for
  idle cores; now every busy Service competes with them, and they got the
  lowest weight on the node. Decision 194 gives them small CPU requests
  (Traefik 100m, each PgBouncer 25m) in the same change.
- A busy Service can take idle cores a Database would have burst into, up
  to twice its CPU. Each keeps its request.
- Rolling decision 192 out restarts every Service once (start before stop)
  and changes the next run of every Job.
- An idle Service still holds its configured CPU in the scheduler's count,
  now paid for: a node fits only as many Services as their configured CPU
  adds up to. CPU is not overcommitted.
- Once memory is built: more Services fit on a node; a node can run out of
  memory in fact while it has room by requests, and then gets slow
  (swap) before the kernel kills anything. Past memory and swap it froze
  instead (Incus dev cluster, 2026-11-30); decision 204
  ([ADR-0020](0020-node-memory-under-pressure.md)) stops a pod before then. During a Site outage all pods
  must fit on one node, which overcommit makes tighter: that is when swap
  thrashes. Pods reach the other Site with their last deploy's request,
  not their full limit.
- Swap holds customer data and Secrets, hence encryption; the swap agent
  needs a writable cgroup mount and root. Only gVisor pods swap (customers'
  and the platform's own under gVisor, such as the Functions runner);
  runc pods, Databases and the platform's other pods, never do.
- A Service's request can be too low for up to a week, until a weekly peak
  has been seen; that only overcommits the node more than counted.
- Customers keep paying for configured memory, so the gain from
  overcommit is ours and can lower the unit price.
- Not chosen: a pool per Project (a ResourceQuota, close to a plan, against
  "utility pricing, not per plan"); burst credits (our own code changing
  cgroup quotas behind the kubelet, uneven performance); a fixed memory
  request of half the limit; customers setting request and limit; billing
  measured memory; the Descheduler now; no CPU limit (the first version);
  measured CPU, or configured CPU plus measured CPU above it (AWS's T
  instances in unlimited mode).
