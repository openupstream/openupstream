# ADR-0011: gVisor stays the only sandbox; no virtual machine per pod

Date: 2026-11-28
Status: accepted

## Context

Customer containers run under gVisor (decision 90). gVisor answers every
system call in user space, which a browser pays for: ProjectMatch's scraper
tests (29 offline Playwright tests, a headed Chromium per test on xvfb) take
about a third to a half longer under gVisor than under runc. Kata Containers
runs a pod in a virtual machine of its own with a real Linux kernel, and was
expected to be faster for such work. Fly.io, AWS Lambda and Fargate
(Firecracker) and Cloud Run's second generation use virtual machines; Cloud
Run's first generation, GKE Sandbox and DigitalOcean App Platform use gVisor.

Kata Containers 4.4.0 was installed next to gVisor as a second RuntimeClass
and the same suite run under runc, gVisor and Kata, one pod at a time with 2
CPUs and 3 GiB (requests equal to limits), from the image
`mcr.microsoft.com/playwright:v1.60.0-noble`, on a Minisforum UM790 Pro
(Ryzen 9 7940HS).

Nested, on a node of the Incus dev cluster (the node is a virtual machine,
kernel 6.8, so Kata's guest runs inside it):

| | runc | gVisor | Kata, Cloud Hypervisor | Kata, QEMU |
| --- | --- | --- | --- | --- |
| The 29 tests, one worker (three runs) | 52–54 s | 75–76 s | 105–110 s | 106–109 s |
| The 29 tests, four workers | 43 s | 61 s | 70 s | 74 s |
| `npm ci` of the workspace | 56 s | 63 s | 126 s | 124 s |
| A loop in Node.js, CPU only | 11.9 s | 13.7 s | 12.6 s | not run |
| Starting 3,000 processes (`/bin/true`) | 2.1 s | 9.5 s | 11.8 s | 11.8 s |
| Ten starts of headless Chromium (`about:blank`) | 6.5 s | 14.9 s | 24.5 s | 27.9 s |

Without nesting, in a privileged Incus container on the same machine (the
host's kernel 7.0 and its `/dev/kvm`; k3s, gVisor and Kata installed in the
container), which is the layering of k3s on a server:

| | runc | gVisor | Kata, Cloud Hypervisor |
| --- | --- | --- | --- |
| The 29 tests, one worker (three runs) | 49–50 s | 65–67 s | 86–87 s |
| The 29 tests, four workers | 40 s | 53 s | 60 s |
| `npm ci` of the workspace | 53 s | 58 s | 61 s |
| A loop in Node.js, CPU only | 12.1 s | 13.0 s | 12.1 s |
| Starting 3,000 processes (`/bin/true`) | 1.9 s | 10.5 s | 5.3 s |
| Ten starts of headless Chromium (`about:blank`) | 5.1 s | 11.3 s | 16.0 s |

Also found:

- The hypervisor is not the cause: QEMU measured like Cloud Hypervisor.
- Nesting cost Kata about a fifth of the suite's time and half of
  `npm ci`'s. The Incus VMs get the host's CPU with AMD-V and nested paging
  (`npt`, `nrip_save`, `vgif`, `vnmi`, `tsc_scale`), so nothing was switched
  off.
- The shared file system (virtiofs) is not what a browser waits for: started
  from a copy in the guest's memory, ten starts took 15.9 s instead of
  17.2 s; with 4 CPUs the copy took 10.3 s. What the rest is spent on was
  not found.
- `idle=poll` in the guest's kernel parameters made Kata slower (nested:
  3,000 processes in 16.0 s): the idle vCPUs spend the pod's CPU limit.
- Memory. An idle Kata pod (busybox, 512 MiB) held 154 MB on the node,
  gVisor 50-60 MB. A guest keeps what it has touched, page cache included:
  the test pod held its whole 3 GiB and about 260 MB beyond, plus about
  190 MB of the node's reclaimable kernel memory for the files virtiofsd had
  open. With the 160 Mi of overhead Kata's own RuntimeClasses reserve, the
  node's kernel killed Cloud Hypervisor during `npm ci`; with 768 Mi it ran.
- Start. Nested, a Kata pod was ready 6 s after it was created, a gVisor pod
  after 1 s.
- The same suite as a One-off job through the API (`oup job run`, the same
  image and size, the sources fetched from a Bucket's Route) ran as under
  gVisor in a plain pod: 75–77 s with one worker.

## Decision

Customer containers run under gVisor only. There is no RuntimeClass that
gives a pod a virtual machine of its own, and Kata is not installed on the
nodes.

## Consequences

- A browser in a Service or Job runs about a third slower than it would
  without a sandbox (nested dev clusters: about a half). That is the fastest
  of what was measured.
- Software that needs a kernel feature gVisor lacks cannot run. A virtual
  machine per pod would be the answer to that, not to speed, and is a new
  decision then.
- The nodes carry one sandbox to update, and a pod's overhead stays at
  64 Mi.
- Not tried, and open to anyone who measures again: gVisor's KVM platform
  on hardware, huge pages for a Kata guest, a block device instead of
  virtiofs for the container's files (another snapshotter in k3s's
  containerd), a production server's CPU, other workloads than a browser.
- To repeat the test: Kata's release archive
  (`kata-static-4.4.0-amd64.tar.zst`) unpacks to `/opt/kata`; the handler is
  a file in `/var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.d/`
  with `runtime_path = "/opt/kata/runtime-rs/bin/containerd-shim-kata-v2"`
  and `ConfigPath` set to
  `/opt/kata/share/defaults/kata-containers/runtime-rs/configuration-clh-runtime-rs.toml`,
  on a node with `/dev/kvm`, `/dev/vhost-vsock` and `/dev/vhost-net`. The
  script that did this is in the history of pull request 120.
