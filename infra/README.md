# infra

The cluster itself. Changes here are deployed together with the control plane,
which is why it lives in the monorepo.

- `helm/` — values files for the off-the-shelf components: Traefik,
  cert-manager, CloudNativePG.
- `monitoring/` — the platform's own monitoring: kube-prometheus-stack,
  Loki and Alloy values, scrape targets and alert rules (ARCHITECTURE.md,
  decisions 106 and 107).
- `gvisor/` — gVisor for customer containers: `install.sh` puts a pinned
  `runsc` on a compute node and into k3s's containerd template, before k3s
  starts; `runtimeclass.yaml` is the RuntimeClass `gvisor`, scheduled only
  on nodes labelled `openupstream.io/gvisor=true` (ARCHITECTURE.md,
  decision 90).
- `swap/` — `setup.sh` puts encrypted swap on a compute node (swap
  partitions on a server, a swap file of a quarter of its memory on a dev
  cluster's VM) and lets the kubelet run with it (`NoSwap`: the swap
  agent gives gVisor pods their swap; ARCHITECTURE.md,
  decision 193), with the kubelet's memory eviction threshold, earlier
  kswapd watermarks and k3s kept out of swap (decision 204).
- `node/` — `sysctl.sh`, the kernel settings every node gets, compute or
  not: inotify limits high enough to follow every pod's logs
  (`fs.inotify.max_user_instances` 8192, `max_user_watches` 524288;
  ARCHITECTURE.md, decision 205). Every node setup runs it.
  `setup-nodes.sh` turns three fresh servers into the k3s cluster, for
  production and for `dev-cluster-hetzner/` (decision 271), with
  `firewall.sh` (the host firewall) and `sshd.sh` (keys only) on each node;
  `servers.env.example` lists its settings. How to use it:
  `docs/self-hosting.md`, section 12.
- `topolvm/` — TopoLVM, the Databases' local volumes: thick logical
  volumes in the volume group `openupstream` on the compute Sites
  (`values.yaml`), made by `vgcreate.sh` from a block device
  (ARCHITECTURE.md, decision 109).
- `garage/` — Garage cluster layout and configuration: replication factor 3,
  three nodes in three Sites, each its own zone (1 on a single-node dev
  cluster).
- `apparmor/` — our copy of containerd's AppArmor profile for containers,
  with the rules Ubuntu 26.04's stacked labels need, so a container's
  processes can signal each other (ARCHITECTURE.md, decision 113).
- `ingress/` — Traefik's values, cert-manager's DNS-01 webhook for bunny.net
  and its issuers, and the platform's public routes (ARCHITECTURE.md,
  "Ingress and failover"; decisions 69, 72, 73).
- `madauth/` — madAuth, sign-in and API keys, as its published image with the
  control plane's sidecar (ARCHITECTURE.md, decision 63).
- `dev-cluster/` — installs the platform onto a k3s cluster for
  development, with nodes in three or more Sites or on a single node,
  after checking the Sites' node labels (ADR-0007), and sets up one Linux
  machine as such a node (ARCHITECTURE.md, decision 112). The node setup
  (`node/setup-nodes.sh`, `dev-cluster-incus/up.sh`,
  `dev-cluster/k3s-single-node.sh`) is the only place that labels nodes.
- `dev-cluster-hetzner/` — a throwaway three-Site k3s cluster on Hetzner
  Cloud for one working session (ARCHITECTURE.md, decisions 33 and 52).

Bootstrap order: servers ordered by hand (ARCHITECTURE.md, decision 117) →
node setup over SSH (`node/setup-nodes.sh`: volume group, host firewall,
SSH, AppArmor profile, kernel settings, gVisor, swap, k3s) → `dev-cluster/install-multi-node.sh` (Helm
releases, Garage layout, control plane, DNS records and health checks). The
backup bucket is made by hand (`docs/self-hosting.md`, section 4). A runbook lives in `docs/runbooks/bootstrap.md` once
the first cluster exists.

Nothing in this directory contains secrets.
