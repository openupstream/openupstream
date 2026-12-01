# dev-cluster-incus

A k3s cluster with the three Sites' layout as three Incus VMs on one
machine in your home network (ARCHITECTURE.md, decision 137). It's the
counterpart of [`infra/dev-cluster-hetzner`](../dev-cluster-hetzner/README.md)
on hardware of your own, and is meant to stay: a long-lived installation to
run apps on and test upgrades of a running cluster, with `snapshot.sh` to
go back. It is installed and updated from `main` only (see
[Update](#update)); a branch is tried on a cluster of its own, which
`branch-cluster.sh` puts on the same host (see [Branch clusters](#branch-clusters)).

| VM | Site | Default size |
| --- | --- | --- |
| `oup-site-1` | `site-1`, compute Site, the default Site | 6 CPUs, 8 GiB, 60 GiB disk + 40 GiB volume |
| `oup-site-2` | `site-2`, compute Site | 6 CPUs, 8 GiB, 60 GiB disk + 40 GiB volume |
| `oup-site-3` | `site-3`, no compute Site, tainted `openupstream.io/quorum-only` | 2 CPUs, 3 GiB, 60 GiB disk |

The defaults fit a 32 GB mini PC that also holds one small branch cluster
(4 + 4 + 2 GiB, decision 207): on 2026-12-01 the platform and one app
(`projectmatch-test`) used 10 GiB inside the three VMs (`COMPUTE_CPUS`,
`COMPUTE_MEMORY`, `QUORUM_CPUS`, `QUORUM_MEMORY`, `ROOT_SIZE`, `VOLUME_SIZE`
change them; `PREFIX`, default `oup`, the names). `SITES` chooses other
Site ids, two compute Sites and then the third (e.g.
`SITES="home-a home-b home-c"`); give the same to `down.sh` and
`snapshot.sh`. The defaults claim no location because a Site id is
permanent: it is stored in node labels, every Database, Service and Job
row and Garage's layout, so set `SITES` to choose your own once. The human
name (e.g. "Minisforum at home") is the Site's description, changed
anytime on the dashboard's "Sites & nodes" page (`/nodes`). A cluster made
before these defaults keeps its names: give it
`PREFIX=oup-home SITES="hetzner-fsn1 ovh-lim netcup-nbg"`. The compute VMs' volumes become the LVM
volume group `openupstream` that TopoLVM allocates the Databases from, as
the servers' NVMe does (decision 109).

What differs from production and the Hetzner dev cluster:

- **One machine.** Stopping a VM is a Site going dark; the host failing is
  every Site at once. The VMs are about 0.1 ms apart, not 6 ms. They
  also share the host's one disk: a VM swapping hard stalls the others'
  I/O. In the memory-pressure test (2026-11-30, ADR-0020) a node past
  memory and swap stalled the second compute VM with it, and etcd lost
  quorum until both were restarted. With decision 204 the same test
  (2026-12-01) kept both VMs up.
- **Home network addresses.** Each VM has a NIC on the host's bridge and
  gets its address from the router. It's the node's InternalIP, with no
  ExternalIP, so `dns.sh` puts the private addresses into DNS. bunny.net
  cannot health-check them, so a dark Site's address stays in DNS
  (decision 137). Nothing is reachable from the internet.
- **No SSH.** Every command in a VM goes through `incus exec`.

The host's setup (Ubuntu, Incus, the bridge, a storage pool, the remote
for your machine, the router's DNS rebinding exception) is in
[docs/self-hosting.md](../../docs/self-hosting.md), section 3.

## Use

On the host, or on your machine with `INCUS_REMOTE` naming the host's
Incus remote:

```bash
INCUS_REMOTE=um790 ./up.sh
```

```bash
export KUBECONFIG=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/infra/dev-cluster-incus/.state/kubeconfig
```

That is the one kubeconfig for this cluster on your machine: `up.sh`
keeps the cluster's state (the k3s token and the kubeconfig) in the
`.state` folder of the repository's main checkout, also when it runs in
another git worktree, so every checkout and every agent session reaches
the cluster with the same file (decision 176). `up.sh` prints the path;
`STATE` names another folder.

```bash
PLATFORM_DOMAIN=home.dev.example.com CUSTOMER_DOMAIN=home.dev.example.app CLUSTER_ISSUER=letsencrypt ../dev-cluster/install-multi-node.sh
```

Set both domains: without them `install-multi-node.sh` takes the Hetzner
dev cluster's (`dev.openupstream.com`, `dev.openupstream.app`) and points
them here. Each is a bunny.net zone or a name inside one, as for a single
node. `CLUSTER_ISSUER=letsencrypt` gives certificates that browsers and
Services trust, instead of the staging ones the multi-node default issues
for a throwaway cluster. Custom domains get no certificate while nothing
is reachable from the internet: their HTTP-01 challenge must reach port 80.

`up.sh` creates the VMs (Ubuntu 24.04, `IMAGE`) on the storage pool `POOL`
(default `default`) with a NIC on `BRIDGE` (default `br0`), the volume
group on the compute VMs (`infra/topolvm/vgcreate.sh`), our AppArmor
profile, the inotify limits every node gets (`infra/node/sysctl.sh`,
decision 205), gVisor on the compute VMs (`infra/gvisor`), and k3s with the
Hetzner dev cluster's settings, then the RuntimeClass `gvisor`. The
compute nodes join with the label `openupstream.io/compute-site=true`,
the first also `openupstream.io/default-site=true`, the third with the
taint `openupstream.io/quorum-only`. This is the only place the nodes are
labelled; the install only checks them
([ADR-0007](../../docs/adr/0007-sites-from-node-labels.md)). k3s applies the
labels only when a node first joins: a cluster made before needs them once
by hand (the commands are in the [dev-cluster README](../dev-cluster/README.md#sites)). Run
again, it completes a VM an interrupted run left without its devices,
starts stopped VMs and installs nothing that is already there. Each wait
(VM agent, address, disk) gives up after `WAIT_SECONDS` (300).
The kubeconfig points at the first VM's address; before switching that
Site off, point it at another VM's.

Give the VMs fixed addresses in the router (DHCP reservations, after the
first run): the DNS records and the kubeconfig name them.

## Update

The cluster takes only what is merged (decision 176). `up.sh` marks it
with the ConfigMap `deploy-source` in `openupstream-system`
(`branch: main`), and every install step of `../dev-cluster` then refuses
to run unless the checkout is a commit of `origin/main` without
uncommitted changes, and `platform.sh` unless the images' commit
(`IMAGE_TAG`) is one too. Apps on it (`projectmatch-test`) then never run
on a control plane that `main` does not have, and no session's deploy
undoes another's. To try a branch, use a cluster of its own: a
[branch cluster](#branch-clusters) on this host, the
[Hetzner dev cluster](../dev-cluster-hetzner/README.md) or a
[single node](../dev-cluster/README.md#a-single-node).

A change to the nodes' setup (`infra/node/sysctl.sh`,
`infra/swap/setup.sh`, gVisor) reaches running VMs only through `./up.sh`
again, also from `main`: its steps are idempotent, the kernel settings
apply at once, and the swap setup restarts k3s once when the kubelet's
settings change.

To update it, in a checkout of `main` that is installed and built
(`npm ci && npm run build`), once the Images workflow of that commit is
done:

```bash
git fetch origin && git switch --detach origin/main
```

```bash
PLATFORM_DOMAIN=home.dev.example.com CUSTOMER_DOMAIN=home.dev.example.app CLUSTER_ISSUER=letsencrypt ../dev-cluster/platform.sh
```

with `KUBECONFIG` as above and every setting the install was given
(`MAIL`, `SIGNUP`, `SIGNUP_ALLOW`, `INITIAL_ADMIN_EMAIL`, `CLI_CLIENT_ID`,
`UPLINK_MBIT`, …): `platform.sh` writes the ConfigMaps again from its
environment, so a setting left out goes back to its default. What the
cluster has now:

```bash
kubectl -n project-00000000-0000-4000-8000-000000000002 get configmap madauth-config control-plane-config -o jsonpath='{range .items[*]}{.data}{"\n"}{end}'
```

`platform.sh` rolls madAuth, the control plane, the dashboard and the
operators to that commit's images; `operators.sh`, `ingress.sh`,
`garage.sh` and `monitoring.sh` are run again only when what they install
changed. This cluster runs monitoring lean (decision 190: one Prometheus,
no Loki, Alloy or Grafana), recorded in the cluster, so `monitoring.sh`
keeps it that way without settings. Take a snapshot first when the update has a migration you may
want to undo.

A cluster made before the mark existed gets it once:

```bash
kubectl -n openupstream-system create configmap deploy-source --from-literal=branch=main
```

Deleting that ConfigMap lifts the rule; `DEPLOY_BRANCH= ./up.sh` creates a
cluster without it.

## Branch clusters

A branch that needs a cluster gets three VMs of its own on this host,
beside the long-lived cluster, and deletes them after the test (decision
207). Name it after the pull request, `pr-<number>`, or `issue-<number>`
before one exists:

```bash
INCUS_REMOTE=um790 ./branch-cluster.sh up pr-212
```

```bash
export KUBECONFIG=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/infra/dev-cluster-incus/.state-pr-212/kubeconfig
```

```bash
PROMETHEUS_REPLICAS=1 PLATFORM_LOGS=off GRAFANA=off PLATFORM_DOMAIN=pr-212.home.dev.example.com CUSTOMER_DOMAIN=pr-212.home.dev.example.app ../dev-cluster/install-multi-node.sh
```

```bash
INCUS_REMOTE=um790 PLATFORM_DOMAIN=pr-212.home.dev.example.com CUSTOMER_DOMAIN=pr-212.home.dev.example.app ./branch-cluster.sh down pr-212
```

The VMs are `oup-pr-212-site-1` to `-3` with 4, 4 and 2 GiB
(`COMPUTE_MEMORY`, `QUORUM_MEMORY` and `up.sh`'s other sizes change them),
and the cluster carries no `deploy-source` mark, so it takes the branch's
checkout and the images of its pushed commit (the Images workflow builds
every branch). Its domains are the long-lived cluster's with the name in
front; it issues Let's Encrypt staging certificates, the multi-node
default, so `curl` needs `-k`. Install it with the lean monitoring (decision
190) as above: the full one does not fit into these VMs.

### The host lease

The host has room for one branch cluster beside the long-lived one, so
`branch-cluster.sh up` first takes the host lease, and a second session
gets "held by pr-212 (cluster) until …" and exit code 3. `WAIT_MINUTES=60`
makes it try every minute for an hour instead. The lease is the Incus
profile `oup-host-lease` on the host (creating a profile fails when it
exists, so taking it is atomic from every machine), with the holder, the
mode and the expiry in its config:

```bash
INCUS_REMOTE=um790 ./lease.sh show
```

It lasts `LEASE_HOURS` (default 3) and `./lease.sh renew pr-212` extends
it. `branch-cluster.sh down` releases it. Nobody takes over an expired
lease silently: `take` then exits with 4 and names the holder, whose
cluster may still be on the host, and `./branch-cluster.sh down <holder>`
(with its domains, or `SKIP_DNS=1`) removes that cluster and the lease.
Ask before removing a cluster whose lease has not expired.

Updating the long-lived cluster from `main` needs no lease: a branch
cluster beside it does not touch it.

### The host to yourself (load tests)

```bash
INCUS_REMOTE=um790 ./branch-cluster.sh up pr-212 --exclusive
```

takes the lease as `exclusive`, stops the long-lived cluster (`power.sh
stop`: its Databases hibernated, then all three VMs; nothing is lost, its
apps are down) and creates the branch cluster with `up.sh`'s full sizes,
so its numbers compare with the long-lived cluster's. While the lease is
exclusive, `up.sh`, `snapshot.sh` and `power.sh start` refuse to run for
any other cluster. `branch-cluster.sh down` deletes the branch cluster,
starts the long-lived one, wakes its Databases and releases the lease.
To load-test `main` itself, do the same with a branch cluster at
`origin/main`: the long-lived cluster carries apps whose own work would
show in the numbers.

### Changing the long-lived cluster's sizes

A VM's memory limit applies at its next start:

```bash
INCUS_REMOTE=um790 ./power.sh stop
```

```bash
for vm in oup-site-1 oup-site-2; do incus config set um790:$vm limits.memory=8GiB; done; incus config set um790:oup-site-3 limits.memory=3GiB
```

```bash
INCUS_REMOTE=um790 ./power.sh start
```

## Snapshots

```bash
INCUS_REMOTE=um790 ./snapshot.sh create before-upgrade
```

```bash
INCUS_REMOTE=um790 ./snapshot.sh restore before-upgrade
```

Both stop all three VMs at once and start them afterwards, so the etcd
members and each Database's two instances are saved at the same moment.
First they hibernate every Database that isn't hibernated already
(CloudNativePG's `cnpg.io/hibernation=on`: Postgres stops cleanly, volumes
and primary stay; marked with the label
`openupstream.io/snapshot-hibernated`), and afterwards they wake the marked
ones once the API and CloudNativePG's webhook answer again; a Database
hibernated on purpose stays so. If anything fails or a wait gives up, the
script still starts the VMs and wakes the Databases. Without that, a primary on a VM that stops first or boots last
fails over, and a platform Database's old primary cannot rejoin (its
archive check fails, see `../dev-cluster/README.md`); seen on the first
snapshots. They need `kubectl` and the state folder's kubeconfig. Measured on the
UM790 Pro: `create` and `restore` about 3 minutes each, then about a
minute until both instances of each Database are ready; a pod that lost
its Database meanwhile (madAuth) can sit in CrashLoopBackOff for a few
minutes more until its next try. The compute VMs' volumes are saved with
them. `list` shows the snapshots, `delete <name>` removes one.
On a ZFS pool, restoring anything but the latest snapshot needs
`zfs.remove_snapshots=true` and deletes the newer ones; btrfs has no such
limit.

## Delete

```bash
INCUS_REMOTE=um790 PLATFORM_DOMAIN=home.dev.example.com CUSTOMER_DOMAIN=home.dev.example.app ./down.sh
```

Both domains are required, as installed: without them the DNS cleanup
would take the Hetzner dev cluster's records (`SKIP_DNS=1` leaves DNS
alone). It asks first (`YES=1` skips the question), then deletes the DNS
records of the install (`../dev-cluster/dns-delete-all.sh`), the VMs with their snapshots, the volumes
and `.state/`. Only the Databases' backups survive.

`scripts.test.mjs` tests the scripts' own logic with a stubbed `incus`
(`npm run test:infra`, part of `npm test`).
