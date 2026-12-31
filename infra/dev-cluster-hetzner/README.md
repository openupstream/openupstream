# dev-cluster-hetzner

A throwaway k3s cluster with the three Sites' layout, for one working
session (ARCHITECTURE.md, decisions 33 and 52). Three Hetzner Cloud VMs
stand in for the Sites (`SITES` and `LOCATIONS`, space-separated, choose
others; the first two are the compute Sites):

| Node | Location | Stands in for |
| --- | --- | --- |
| `oup-dev-hetzner-fsn1` | fsn1 | `hetzner-fsn1`, compute Site, the default Site |
| `oup-dev-ovh-lim` | hel1 | `ovh-lim`, compute Site (Hetzner Cloud has no Limburg) |
| `oup-dev-netcup-nbg` | nbg1 | `netcup-nbg`, no compute Site, tainted `openupstream.io/quorum-only` |

Three `cpx32` cost about €0.20 an hour together (gross, October 2026). The
two compute VMs each get a 40 GB Hetzner Cloud Volume as the LVM volume
group `openupstream`, where TopoLVM puts the Databases' volumes, as on the
servers' NVMe (decision 109); both cost about €0.005 an hour. `down.sh`
deletes them with the VMs. These scripts create and delete the VMs only; the platform is installed
onto them by [`infra/dev-cluster`](../dev-cluster/README.md) in its
`multi-node` layout, which also runs on any other cluster with nodes in
three or more Sites. For one machine instead, see its single-node layout.

## Use

Needs `hcloud` with a context for the dev Cloud project, `ssh`,
`curl` and `jq` ([docs/self-hosting.md](../../docs/self-hosting.md),
section 3), and for the install what `infra/dev-cluster` lists.

```bash
./up.sh
```

```bash
export KUBECONFIG=$PWD/.state/kubeconfig
```

```bash
FUNCTION_RUNNER_MEMORY_MB=1536 ../dev-cluster/install-multi-node.sh
```

`up.sh` creates the VMs, their volumes and Hetzner's firewall (SSH and the
Kubernetes API only from your IP, HTTP and HTTPS from everywhere,
everything between the nodes), then runs `infra/node/setup-nodes.sh`, the
node setup production uses (decision 271): the nodes' own firewall, SSH
with keys only,
the inotify limits every node gets (`infra/node/sysctl.sh`, decision 205),
gVisor on the two compute nodes (`infra/gvisor`), their volumes with the
volume group (`infra/topolvm/vgcreate.sh`), and k3s with embedded
etcd and flannel `wireguard-native`, each node's public address as its
ExternalIP (which `dns.sh` puts into DNS), then the RuntimeClass `gvisor`.
The compute nodes join with the label `openupstream.io/compute-site=true`,
the first also `openupstream.io/default-site=true`, the third with the
taint `openupstream.io/quorum-only`. This is the only place the nodes are
labelled; the install only checks them
([ADR-0007](../../docs/adr/0007-sites-from-node-labels.md),
[dev-cluster README](../dev-cluster/README.md#sites)). An admin names
each Site on the dashboard's "Sites & nodes" page (`/nodes`).

The kubeconfig points at the first node (`hetzner-fsn1`). Before switching that Site
off, point it at another node's IP (all three serve the API).

When done:

```bash
./down.sh
```

It deletes the DNS records in both zones (through `../dev-cluster/dns-delete-all.sh`;
`PLATFORM_DOMAIN` and `CUSTOMER_DOMAIN` if you set others), the VMs and
their volumes, the firewall (first taken off the label selectors it is
applied to, which Hetzner counts as a use even without servers), the SSH key
and `.state/`. Backups the session wrote stay in the
bucket; Buckets lived on the VMs and are gone with them. If `hcloud`
cannot list the servers (an expired token, another active context), it
deletes nothing; if a later call fails, it stops there and keeps `.state/`,
so running it again picks up where it stopped.

### The daily budget

`up.sh` spends at most €1 a day (decision 261), which is 4 hours of the
default cluster. Before it creates anything it reserves the planned hours,
2 unless `HOURS` says otherwise, at Hetzner's current price, and refuses
when they do not fit into what is left of the day. `down.sh` replaces the
reservation with the hours the cluster really ran, each started hour in
full, and prints the cost.

```bash
HOURS=1 NAME=pr-212 ./up.sh
```

To see today's clusters and total, and to give this checkout's cluster
another hour:

```bash
./budget.sh
```

```bash
./budget.sh extend 1
```

The ledger is `~/.local/state/openupstream/hetzner-costs.csv`
(`COST_LEDGER`), one per machine, so the sessions of all worktrees share
it. `BUDGET_EUR=2 ./up.sh` raises the limit for one run; an agent does
that only with the maintainer's go-ahead.

- A cluster counts on the day it was created, also when it runs past
  midnight.
- A cluster that is past its hours bills on, about €4.80 a day, until it is
  deleted: by the job below, or with `NAME=pr-212 ./down.sh`, which also
  closes its entry when the servers are already gone. Until then `up.sh`
  refuses to create another and names it.
- The amounts are estimates from list prices. The prices of the volumes
  and IPv4 addresses are constants in `budget.sh`. Clusters made on
  another machine or without `up.sh` are not in the ledger; the invoice is
  what counts.

### Deleting overdue clusters

On the maintainer's Mac a launchd job runs `reaper.sh` every 10 minutes
(decision 263). It deletes a cluster with `down.sh` 15 minutes after its
reserved hours ended, also while a test still runs on it: extend the hours
in time (`./budget.sh extend 1`). Install it once, and again from `main`
after a change to the scripts it copies (`up.sh` prints a note then):

```bash
./reaper.sh install
```

`./reaper.sh check` says whether it runs, `./reaper.sh uninstall` removes
it. It works on a copy of the scripts in
`~/.local/share/openupstream/dev-cluster-reaper`, with the `hcloud`
context that was active at the install, and logs to
`~/.local/state/openupstream/dev-cluster-reaper.log`.

- It deletes only clusters in the ledger; one made without `up.sh` or on
  another machine it does not know. One made in another `hcloud` context
  stays, with its entry open and a line in the log.
- The 15 minutes start another billed hour, about €0.20 more than was
  reserved, so a day can end slightly above the budget.
- It does not remove the DNS records of a cluster made with a `PREFIX` of
  its own, whose domains it does not know.
- While the Mac sleeps or is off, nothing is deleted; the job runs again
  when it wakes.
- The checkout that made the cluster keeps its `.state/`; `./down.sh`
  there removes it.

### A cluster per branch

Several clusters can exist at once, so sessions that work on different
branches never share one (decision 208). Give each the pull request's name:

```bash
NAME=pr-212 ./up.sh
```

```bash
FUNCTION_RUNNER_MEMORY_MB=1536 PLATFORM_DOMAIN=pr-212.dev.openupstream.com CUSTOMER_DOMAIN=pr-212.dev.openupstream.app ../dev-cluster/install-multi-node.sh
```

The servers, volumes, firewall and SSH key are then named
`oup-dev-pr-212…` and carry the label `cluster=oup-dev-pr-212` beside
`openupstream=dev`, and the firewall applies to that cluster's servers
only. `up.sh` prints the install command with the domains, and writes the
name into `.state/`, so `./down.sh` in the same checkout deletes this
cluster, its DNS records under those domains, and nothing of another one.
From another checkout, `NAME=pr-212 ./down.sh` does the same without the
waitlist's record, and leaves that checkout's own `.state/` alone. The checkout takes the branch's commit: the Images
workflow builds every pushed branch.

The install command `up.sh` prints sets `FUNCTION_RUNNER_MEMORY_MB=1536`
(decision 237): each Functions runner replica then requests 1.5 GiB with
a pool of 1024 MB for running requests, where production has 2 GiB and
1536 MB. With 2 GiB the install stops at the runner's rollout on three
`cpx32` (seen on `pr-250` and `pr-263`): the second replica needs about
0.25 GiB more than the default Site's node has left beside the pods that
run once (Grafana, the operators). So on such a cluster two requests of
512 MB fill a replica, not three. The cluster records the size
(ConfigMap `function-runner/function-runner-settings`), and a later
`../dev-cluster/platform.sh` keeps it. With a larger `SERVER_TYPE`, leave
the setting out. The default Site's node is then at 97% of its memory
requested: a test that runs Services of its own makes room with
`GRAFANA=off` or `PLATFORM_LOGS=off` (decision 190).

Each cluster bills by the hour until it is deleted. To see every dev
cluster and its age:

```bash
hcloud server list --selector openupstream=dev -o columns=name,age,labels
```
