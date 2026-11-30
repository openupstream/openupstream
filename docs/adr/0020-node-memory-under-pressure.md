# ADR-0020: A node out of memory and swap

Date: 2026-11-30
Status: accepted

Decision 204 in `ARCHITECTURE.md` indexes it. It changes parts of decision
193 ([ADR-0016](0016-services-burst-cpu-and-overcommit-memory.md)): what
happens when a node runs out of memory in fact while it has room by
requests.

## Context

Decision 193 overcommits memory. A Service's request follows its measured
use, the scheduler places by requests, and swap of a quarter of the
memory takes short peaks. Its expected failure mode: "a full node gets
slow (swap) before the kernel kills anything". Build order 14 left
untried "a node under real memory pressure with Databases on it". That
test was run on the Incus dev cluster on 2026-11-30, from `main`.

### The test

The Incus cluster runs three VMs on one mini PC. The compute VMs have
10 GiB of memory, 2.4 GiB of encrypted swap and one btrfs storage pool
shared by all three. In a Project of its own:

- A production Database of 512 MB with a 282 MB table. Its primary was on
  oup-site-1, and a probe ran lookups and an aggregate every 5 s.
- Five Services of 1 GB that idled for an hour; the sizing pass lowered
  their requests to 75 MiB. Redeployed with `PODINFO_STRESS_MEMORY=900`
  (900 MB used each) and no memory change, so the template kept 75 MiB,
  all five ran on oup-site-1.

What happened, as `node_memory`, the probe and the kernel log showed it:

| Step | oup-site-1 | Database |
|---|---|---|
| Before | 44% used, 25 MiB swap | lookups 51–110 ms, aggregate ≈ 260–310 ms |
| Five Services use 900 MB each (17:19) | 80–84% used, 850 MiB swap, 1,560 pages/s swapped out | lookups up to 296 ms during the burst, back to ≈ 135 ms in a minute |
| Two more of 1 GB, request = limit (17:21) | 83% used, swap 2,384 of 2,468 MiB | lookups up to 392 ms, back to ≈ 140 ms |
| Three pods of 900 MB pinned to the node, past memory and swap (17:26) | froze within 60 s | lost with the node |

- Swap went only to the gVisor pods. The Database pods (runc, `NoSwap`)
  swapped nothing and kept 409 MiB of page cache, and the aggregate
  barely moved. Lookups slowed about threefold while the kernel swapped
  out and recovered within a minute. Swap did what decision 193 meant it
  to do, up to that point.
- The sizing pass raised the five Services' requests back to their limit
  within 5 minutes (peak × 2 ≥ limit). Two in-place resizes went through.
  The kubelet deferred the other three ("Node didn't have enough
  resource: memory"), so those pods kept 76 MiB granted while using
  900 MiB. Nothing ever moved them, and a replacement would have come
  back with the template's 75 MiB to the same node.
- The kubelet never evicted and never reported `MemoryPressure`. k3s
  configures `evictionHard` for its disks only
  (`imagefs.available: 5%`, `nodefs.available: 5%`). A kubelet given any
  hard threshold drops every default, including `memory.available<100Mi`,
  so it had no memory threshold at all.
- `NodeMemoryAbove80Percent` was pending at 17:26. It needs 10 minutes
  above 80%; the node froze after 6.
- Past memory and swap, the kernel's OOM killer stopped one overcommitted
  pod's sandbox (`gvisor_sentry`, `oom_score_adj` 993, 781 MB of shmem,
  as gVisor holds its memory). That did not end it: reclaim kept every
  process, the incus-agent, journald, containerd and k3s, blocked for over
  2 minutes, and the node never came back on its own. The second compute
  VM hung at the same second. Its swap file and disk are on the same
  btrfs pool, which the first one's swap I/O saturated; that part comes
  from the dev cluster's one disk. With two of three etcd members stuck,
  the API was down for the whole cluster. A forced restart of oup-site-1
  alone brought it back for 3 minutes, until its pods started and filled
  it again. The cluster recovered after both compute VMs were restarted,
  the node with the pods' replacements cordoned, and the test load
  deleted. All Databases came back healthy, with no data lost.

### What others do

- Kubernetes evicts at `memory.available<100Mi` by default
  ([node-pressure eviction](https://kubernetes.io/docs/concepts/scheduling-eviction/node-pressure-eviction/)),
  ranking pods by use above request. Its
  [swap guide](https://kubernetes.io/docs/concepts/cluster-administration/swap-memory-management/)
  advises an eviction threshold slightly below `vm.min_free_kbytes`, so
  pods may swap before they are evicted. It also advises keeping system
  daemons out of swap (`memory.swap.max` 0) and giving them I/O priority.
  The [swap tuning study](https://kubernetes.io/blog/2025/08/19/tuning-linux-swap-for-kubernetes-a-deep-dive/)
  found that the default watermarks (`min_free_kbytes` about 68 MB,
  `watermark_scale_factor` 10) "quickly led to OOM kills and even
  unexpected node restarts" when memory was allocated fast. It raised
  both, so that kswapd starts reclaiming earlier.
- The kubelet does not count swap. A node with swap full and memory
  nearly gone looks the same to it as one without swap.
- systemd-oomd kills, in user space, the cgroup with the most swap once
  swap is 90% used (`ManagedOOMSwap`), or the one under most pressure once
  memory pressure stays high (`ManagedOOMMemoryPressure`). Fedora and
  Ubuntu desktops run it for that reason: the kernel's OOM killer acts
  too late.
- The Vertical Pod Autoscaler's `InPlaceOrRecreate` mode falls back to
  evicting a pod, which is recreated with the new request, when an
  in-place resize is infeasible or stays deferred
  ([VPA](https://kubernetes.io/docs/concepts/workloads/autoscaling/vertical-pod-autoscale/)).

## Decision

**Decision 204.** Four changes, all on top of decision 193:

1. **The kubelet evicts for memory again:** `evictionHard`
   `memory.available: 100Mi` (the Kubernetes default), with k3s's
   disk thresholds restated beside it, in the kubelet drop-in that
   `infra/swap/setup.sh` writes.
2. **kswapd starts earlier:** `vm.min_free_kbytes` is 1% of memory,
   at least 128 MiB, and `vm.watermark_scale_factor` is 200 (2% of memory
   between watermarks). The eviction threshold stays below
   `min_free_kbytes`, as Kubernetes advises. k3s never swaps
   (`MemorySwapMax=0` on its unit: the kubelet, containerd and the node's
   etcd member).
3. **The swap agent guards the node.** Every 2 s it reads
   `/proc/meminfo` and `/proc/pressure/memory`. It acts when swap is 90%
   used and at most 10% of memory is available, or when `full avg10` of
   the memory pressure reaches 20%. Then it stops the gVisor pod holding
   the most swap (`cgroup.kill` on the pod's cgroup), one per 20 s.
   - Full swap with memory to spare is decision 193 working, and is left
     alone; the test's state before the freeze (96% swap, 17% available)
     stops nothing.
   - Only gVisor pods swap, so a Database or the platform's own runc pods
     are never chosen.
   - The kill is local and immediate. It needs no API server, which a node
     short of memory may not answer (the test lost the whole cluster's
     API).
4. **A raise that does not fit rolls the Service.** When the sizing pass
   finds a pod whose in-place raise the kubelet deferred or found
   infeasible, it writes the request to the pod template
   (`template_memory_request_mb`). The Services operator then rolls the
   Service, start before stop, and the scheduler places the new pods where
   their request fits, as VPA's `InPlaceOrRecreate` does.
   - The pass waits for the kubelet once: the roll comes at the pass
     after the resize, 5 to 10 minutes after use went above the request.
   - Lowering never rolls: a smaller request always fits.

Not chosen:

- systemd-oomd itself: it needs the kubelet on the systemd cgroup driver
  with a policy on `kubepods.slice`. It would choose among all pods by
  swap or pressure without knowing which are customers'. It is one more
  daemon to configure on each server, where the swap agent already runs
  as root on the right cgroups.
- A higher eviction threshold, or a soft one: the kubelet does not count
  swap, so `memory.available` stays high until swap is full and then
  falls in seconds. A threshold high enough to act earlier would also
  evict pods the kernel could have swapped.
- Evicting through the API instead of `cgroup.kill`: it is the graceful
  way, and the decision 203 pass would record it as `evicted`. But it
  needs the API server just when it may not answer, and it waits for the
  pod's grace period.
- Swap-limit totals capped to the node's swap: they bound swap, not
  memory, and a node runs out of memory all the same.
- No overcommit: decision 193's gain stays. The test showed swap carrying
  a node at 84% with full swap, with the Database three times slower for
  lookups for a minute and then fine.

## Consequences

- A node short of memory and swap stops the overcommitted Service holding
  the most swap within about 2 s. That Service's container is killed (a
  non-zero exit) and restarted by the kubelet on the same node. The
  decision 203 pass records it as `crashed`, not `out_of_memory`; nothing
  tells the customer the node ran out of memory. The sizing pass then
  raises its request and, if the node has no room by requests, rolls it
  elsewhere.
- A Service rolls by itself when its use outgrows a request its node
  cannot grant. That is a restart of its pods (start before stop) the
  customer did not ask for, rare, and better than running far above what
  the scheduler counts.
- The kubelet now evicts at 100 MiB available and reports
  `MemoryPressure`, which taints the node for new pods.
- Setting `min_free_kbytes` keeps 1% of memory free (655 MB on 64 GB), and
  kswapd swaps a little earlier.
- k3s's memory is never swapped, so it keeps answering while customers'
  pods swap.
- The guard's thresholds (90% swap, 10% available, 20% full pressure) are
  estimates. They come from one test on a 10 GiB VM, not from the 64 GB
  servers.
- Not covered: a dev cluster's VMs share one disk, so swap I/O on one
  stalls the others. The Hetzner dev cluster and the servers have a disk
  per node.
- To be tried on the Incus dev cluster: the same test again with these
  changes, and a Site outage with lowered requests, which is still open.
