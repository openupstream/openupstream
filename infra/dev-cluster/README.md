# dev-cluster

Installs the platform onto a k3s cluster for development, in one of two
layouts (ARCHITECTURE.md, "Dev clusters"; decision 112,
[ADR-0004](../../docs/adr/0004-single-node-dev-cluster.md)):

| Layout | Nodes | For | The cluster comes from |
| --- | --- | --- | --- |
| `multi-node` | in three or more Sites, two or more of them compute Sites | everything, failover included; the layout of production | [`infra/dev-cluster-hetzner`](../dev-cluster-hetzner/README.md): three Hetzner Cloud VMs per working session; [`infra/dev-cluster-incus`](../dev-cluster-incus/README.md): three Incus VMs on one machine at home, long-lived |
| `single-node` | one, standing in for every Site | development on one machine; one copy of everything, no failover | `k3s-single-node.sh`: any x86_64 Linux machine you can reach over SSH |

`install-multi-node.sh` and `install-single-node.sh` record the layout in
the ConfigMap `openupstream-system/cluster-layout` and then run the steps
below in order. Each step reads the layout from there, so one may be run
again on its own and installs the same way; the two scripts refuse a
cluster whose nodes do not match (see "Sites"), and a recorded layout never
changes. Next to the layout they
record the cluster id, generated once as `<date>-<random>` (`CLUSTER_ID`
chooses it, e.g. `production`): the folder in the backup bucket that all of
the cluster's Databases archive into (decision 149). A cluster installed
before it gets one when a step next runs; its Databases then archive into
that new, empty folder, with a base backup only from the next scheduled
one (03:00). The Databases' volumes come
from TopoLVM on the compute nodes (decision 109) and from k3s's
local-path provisioner on a single node (decision 112).

`platform.sh` runs code of this repository on your machine
(`operators/scripts`), so it and the two install scripts first check that
the repository is installed, no earlier than `package-lock.json` changed,
and its SDK built no earlier than its sources changed (`npm ci && npm run build`; a new git worktree needs both).

`scripts.test.mjs` tests the scripts' own logic with stubbed `kubectl` and
`curl` (`npm run test:infra`, part of `npm test`).

Both need `kubectl`, `helm`, `jq`, Node, the AWS CLI profiles
`openupstream-backup` (backups) and `openupstream-ses` (madAuth's e-mails,
or `MAIL=log`), the bunny.net API key in
`~/.config/openupstream/bunny-api-key`, and DNS zones on bunny.net for the
domains; [docs/self-hosting.md](../../docs/self-hosting.md) says how to set
them up.

## Sites

Nothing here names a Site: the nodes say which there are
([ADR-0007](../../docs/adr/0007-sites-from-node-labels.md)).

| On the node | Meaning |
| --- | --- |
| label `topology.kubernetes.io/zone=<id>` | its Site's id, a label value |
| label `openupstream.io/compute-site=true` | its Site is a compute Site: Databases, Services, Jobs, Traefik, TopoLVM and the platform's pods run there |
| label `openupstream.io/default-site=true` | its Site is the default Home site, exactly one compute Site |
| taint `openupstream.io/quorum-only=true:NoSchedule` | on every node outside the compute Sites: only etcd, Garage, Loki and the node agents run there |

The node setup sets them, and nothing else does: as k3s flags when the
node joins (k3s applies them only at its first registration).
`../dev-cluster-hetzner/up.sh` and `../dev-cluster-incus/up.sh` do it for
their three VMs, `k3s-single-node.sh` for its node:

```bash
k3s server ... --node-label topology.kubernetes.io/zone=home-a \
  --node-label openupstream.io/compute-site=true --node-label openupstream.io/default-site=true
```

A Site id is permanent: node labels, every Database, Service and Job row
and Garage's layout store it, so choose it once, claiming no more than
you mean to keep (e.g. `site-1`, not a city). Its human name, e.g.
`Minisforum at home`, is the Site's description: an admin sets and
changes it anytime on the dashboard's "Sites & nodes" page (`/nodes`),
and the control plane stores it.

The install scripts never change a label: before recording the layout they
check them (`check_sites` in `lib.sh`) and refuse, recording nothing, with
the `kubectl label` or `kubectl taint` command that fixes each problem.
Every node needs a Site, and all nodes of a Site the same compute and
default label; exactly one default Site, a compute one. `multi-node` also
needs at least two compute Sites (a Database's standby goes to another
one), at least three Sites in all (etcd's and Garage's quorum) and the
taint on exactly the nodes outside the compute Sites; any number of Sites
beyond that. What survives a Site failure by running twice (madAuth, the
control plane, the dashboard, Prometheus, Alertmanager, CoreDNS, the
CloudNativePG operator) runs in two different compute Sites; Garage and
Loki keep three copies in three Sites. `single-node` needs exactly one
node, labelled compute and default.

While the cluster runs, the control plane checks the same rules (decision
153): the dashboard's "Sites & nodes" page (`/nodes`, for madAuth's admins)
shows every node and marks the ones that need attention with the command
that fixes them, e.g. a node joined by hand without its labels, and the
alerts of the group `sites` in `infra/monitoring/rules.yaml` fire after 10
minutes.

To move the default Site, label the new one and take the label off the
old one:

```bash
kubectl label nodes -l topology.kubernetes.io/zone=<new> openupstream.io/default-site=true
kubectl label nodes -l topology.kubernetes.io/zone=<old> openupstream.io/default-site-
```

A cluster set up before ADR-0007 has neither label; label it once, e.g. a
dev cluster:

```bash
kubectl label nodes -l 'topology.kubernetes.io/zone in (hetzner-fsn1,ovh-lim)' openupstream.io/compute-site=true
kubectl label nodes -l topology.kubernetes.io/zone=hetzner-fsn1 openupstream.io/default-site=true
```

## A single node

For development only: losing the node loses every Database, Bucket and
Service on it, and only the Databases' backups survive. Databases are
stored with k3s's local-path provisioner on the root filesystem, not
TopoLVM: their sizes are not reserved, so one can fill the disk, the API
accepts any size unchecked, growing a Database's storage never completes
(local-path cannot expand a volume), and storage does not grow by itself
(decision 111): `platform.sh` tells the control plane that the volumes
are the node's own disk (`DATABASE_VOLUMES=shared`, decision 124), so a
Database's disk use shown by the API is Postgres's own figure. Usage is
shown and metered as on any cluster.
The node's
Site is `SITE` (default `site-1`), labelled at join as the only
compute Site and the default one; name it on the "Sites & nodes" page
afterwards.

```bash
SITE=home ./k3s-single-node.sh root@192.168.1.50
```

It installs our AppArmor profile for containers (`infra/apparmor`,
needed on Ubuntu 26.04, decision 113), sets the inotify limits every node
gets (`infra/node/sysctl.sh`, decision 205; both on every run), gVisor and
then k3s on that machine
over SSH (as root, or as a
user with passwordless sudo; ports 80, 443 and 6443 must be free), labels
the node, applies the RuntimeClass `gvisor` and writes the kubeconfig to
`.state/kubeconfig`. Run again, it installs nothing on a machine that
already has k3s and only fetches the kubeconfig, since both installers
restart k3s (`REINSTALL=1` to install again, e.g. for a new
`K3S_VERSION`). The kubeconfig names the host that ssh resolves the target
to (`HOST` to override).

For a machine in a Tailscale network, reached only from there, give k3s the
machine's Tailscale address as its ExternalIP, so DNS points at that
instead of the home network's address:

```bash
NODE_ADDRESS=$(ssh root@minisforum tailscale ip -4) ./k3s-single-node.sh root@minisforum
```

The names then resolve everywhere but lead to the node only from devices in
the tailnet. Customer containers cannot reach the tailnet: the egress
policies leave out `100.64.0.0/10` and `fc00::/7` and allow the node's own
addresses on 80 and 443 only (decision 105). A machine that already runs k3s can be used as it is
if gVisor was installed before k3s first started (`infra/gvisor`) and the
node carries the labels `topology.kubernetes.io/zone=<Site id>`,
`openupstream.io/compute-site=true`, `openupstream.io/default-site=true` and
`openupstream.io/gvisor=true`.

```bash
export KUBECONFIG=$PWD/.state/kubeconfig
```

```bash
PLATFORM_DOMAIN=home.example.com CUSTOMER_DOMAIN=home.example.app ./install-single-node.sh
```

Both domains are required (there are no defaults, so a single node never
takes over the Hetzner dev cluster's zones) and must be set again whenever
a step runs on its own. Each is a bunny.net zone or a name inside one,
e.g. `home.dev.example.com` in the zone `dev.example.com`. `dns.sh` points
them at the node's own address as Kubernetes reports it: in a home network
a private address, which resolves everywhere but leads to the node only
inside that network; nothing needs to be open from the internet.
Certificates come from Let's Encrypt (production, `CLUSTER_ISSUER` to
change it) through the DNS-01 challenge, which needs no inbound
connection. Give the machine a fixed address in the router, and if the
router has DNS rebinding protection (a Fritz!Box, for example), add both
domains as exceptions there, or it drops the answers. Custom domains get no
certificate on such a cluster: their HTTP-01 challenge must reach port 80
from the internet.

## Three or more Sites

```bash
../dev-cluster-hetzner/up.sh
```

```bash
export KUBECONFIG=$PWD/../dev-cluster-hetzner/.state/kubeconfig
```

```bash
./install-multi-node.sh
```

Both dev clusters' `up.sh` label the nodes when they join (see "Sites").
`PLATFORM_DOMAIN` and `CUSTOMER_DOMAIN` default to `dev.openupstream.com`
and `dev.openupstream.app`, `CLUSTER_ISSUER` to Let's Encrypt staging.

## The steps

`operators.sh` installs cert-manager, whose
Certificates own their Secrets (so a custom domain's key goes with its
Certificate), TopoLVM on the compute nodes
(`infra/topolvm`, StorageClass `topolvm-provisioner`, which
`database-config.json` names; a single node uses `local-path` instead),
CloudNativePG
and the Barman Cloud Plugin at the versions in
`operators/crds`, spreads CoreDNS and the CloudNativePG operator over the
compute Sites (once each on a single node), and creates the backup
credentials Secret in `openupstream-system`.

`ingress.sh` installs cert-manager's DNS-01 webhook for bunny.net, the
Let's Encrypt issuers and Traefik on the compute nodes, and points
`PLATFORM_DOMAIN` at them as a bunny.net record
(`dns.sh`), health-checked when there are two to choose from and they are
public addresses (private ones, as on the Incus dev cluster, cannot be
checked from outside). A cordoned compute node, or one named in
`DNS_WITHOUT`, gets no record and loses the ones it has (decision 231;
[node maintenance](../../docs/runbooks/node-maintenance.md)).

`garage.sh` runs Garage with three nodes in three Sites, or one node with one copy
(`infra/garage`), generates its RPC
secret and admin token once (the token also goes to the platform Project's
namespace for the control plane), assigns the layout (a node's zone is its
Site, `GARAGE_CAPACITY` each, 20 GB by default) and serves the S3 API at
`https://<bucket>.s3.CUSTOMER_DOMAIN`, with a wildcard certificate.
It also makes `*.CUSTOMER_DOMAIN` Traefik's default certificate, for
every Project's default hostname, and points `*` and `*.s3` at the compute
nodes. On the Hetzner dev cluster both certificates come from Let's Encrypt
staging, which a Service
reaching a Bucket does not trust (`unable to get local issuer
certificate`); to run one, as the `spa-api` demo app does, use
`CLUSTER_ISSUER=letsencrypt ./garage.sh`, which may run again on a
running cluster. Let's Encrypt issues the same names at most five times a
week. On 2026-11-10 every DNS-01 challenge failed in both zones for an
afternoon with NXDOMAIN for the TXT record, although both bunny.net
nameservers (IPv4 and IPv6, any letter case) and the public resolvers
served it; on 2026-11-15 the same setup issued at once, so the cause was
outside this repository (Let's Encrypt was rolling out more validation
perspectives then). If it happens again, `garage.sh` and `platform.sh`
stop at their certificate wait, after everything but the operators that
`platform.sh` installs last; Traefik serves its default certificate
meanwhile, so the API works with `-k`.

`platform.sh` creates the platform Project's Databases (the control plane's and
madAuth's), runs madAuth with its sidecar, the control plane and the
dashboard (once each on a single node), the public
routes with their certificate (with Let's Encrypt staging clients need `-k`)
and the Databases, Routes and Services operators, with the GHCR images of the current commit
pinned by digest (`IMAGE_TAG` to choose others; the commit must be pushed
and its Images workflow done). On a cluster marked as installed from one
branch (the ConfigMap `deploy-source` in `openupstream-system`, which the
Incus dev cluster's `up.sh` writes with `branch: main`), every step first
checks that the checkout is a commit of that branch on `origin` without
uncommitted changes, and `platform.sh` that the images' commit is one too
(decision 176; [updating the Incus dev cluster](../dev-cluster-incus/README.md#update)). The DatabaseConfig is `database-config.json`,
with the cluster's layout added.
madAuth sends real e-mails through SES; `MAIL=log ./platform.sh` writes
them to the sidecar's log instead. It also installs the CPU agent and the
bandwidth agent on the compute nodes, and the Functions runner in the
namespace `function-runner` (decision 159), with an empty configuration
until the Functions operator exists. Each of its replicas requests 2 GiB
of memory; a dev cluster short of memory sets `FUNCTION_RUNNER_MEMORY_MB`
(at least 1024; all but 512 MiB of it is the pool running requests
reserve from), which the script records in the ConfigMap
`function-runner/function-runner-settings` and keeps on later runs until
it is set again (decision 237). The bandwidth agent lowers the
customer pods' limits while a node's uplink is above 80% of its speed,
which it reads from the node's network interface: set `UPLINK_MBIT` (for
all nodes, in Mbit/s) where the interface reports none, as on a VM, or
more than the line carries, as a home machine's does; without a speed it
lowers nothing (decision 122). To try the payment-method gate without a
billing service, set `NEW_ACCOUNT_HOLDS=payment-method` and
`BILLING_CALLERS` to a ServiceAccount you lift Holds with (control-plane
README, "Internal API"). To close sign-up as the hosted service does, with
the waitlist (decision 215), set `SIGNUP=closed`, `WEBSITE_URL` to the
website whose form posts to it (a Bucket of a Project with a Route, built
with `CONSOLE_URL=https://<platform domain>`; website/README.md), and
`SIGNUP_ALLOW` to your own address, so you can still create users
(docs/self-hosting.md, "Sign-up and the waitlist").

`monitoring.sh` is the platform's monitoring and runs in both install
scripts before `platform.sh`, which points the control plane at its
Prometheus: what Resources use now (the API's `/usage`, the dashboard),
metering and storage auto-grow all read it (decision 124). Run that way it
sends no alerts. For alerts by e-mail and the dead man's switch
(docs/self-hosting.md, section 10), with the healthchecks.io ping URL in
`~/.config/openupstream/healthchecks-ping-url-dev`, set `ALERT_EMAIL` for
the install or run it again:

```bash
ALERT_EMAIL=you@example.com ./monitoring.sh
```

It installs kube-prometheus-stack (Prometheus and Alertmanager twice, in
two compute Sites, Grafana), the scrape targets and alert rules of
`infra/monitoring`, and Loki with Alloy, Loki's data in a Garage bucket of
its own. On a single node Prometheus, Alertmanager and Loki run once, Loki
with one copy. A dev cluster short of memory can run less (decision 190):
`PROMETHEUS_REPLICAS=1` runs one Prometheus instead of two (about 1.6 GB),
`PLATFORM_LOGS=off` no Loki and Alloy (about 2.6 GB on three nodes; the
platform's own logs are then kept nowhere, `kubectl logs` still works) and
`GRAFANA=off` no Grafana (about 1.1 GB). The script records them in the
ConfigMap `monitoring/monitoring-settings` and keeps them on later runs
until they are set again; turning one back on installs it again. Metering,
storage auto-grow, the usage and the dashboard's capacity page need only
Prometheus.

```bash
PROMETHEUS_REPLICAS=1 PLATFORM_LOGS=off GRAFANA=off ./monitoring.sh
``` `DatabaseWalNotArchived` fires for the
platform's Databases, whose backups do not work on a dev cluster (see below), and
mails the address once a while. On the Hetzner dev cluster the kubeconfig
points at hetzner-fsn1's
API server: to watch the cluster with that node switched off, use a copy
with another node's address as `server`.

A custom domain (control-plane README) needs a hostname outside both dev
zones, which are reserved; `test.openupstream.com` is a third zone on
bunny.net for that, empty between sessions. Claim e.g.
`shop.test.openupstream.com`, publish its TXT record there, verify, point a
CNAME at `ingress.dev.openupstream.app`, then add a Route. The Routes
operator then requests its certificate through HTTP-01 from Let's Encrypt
staging. Delete the two records afterwards:
`../dev-cluster-hetzner/down.sh` does not touch that zone. This needs the
multi-node cluster: HTTP-01 must reach port 80 from the internet.

The dashboard is at `https://PLATFORM_DOMAIN` (sign up and sign in there
in a browser), madAuth at `https://PLATFORM_DOMAIN/auth`, the API at
`https://PLATFORM_DOMAIN/api` (it was at `api.PLATFORM_DOMAIN` before
decision 120: on a cluster installed then, run `ingress.sh` and
`platform.sh` again, and sign in again with `oup login --api
https://PLATFORM_DOMAIN/api`, since `oup` keeps the address it signed in
at); the examples use the Hetzner dev cluster's
`dev.openupstream.com` (drop `-k` with a production certificate). Without a browser, and before
`infra/madauth/sign-in-methods.sh` asked every password sign-in for a
second factor (decision 222), sign up with e-mail and password
through madAuth's HTTP API (`Origin` must be the allowed origin), and
confirm with the code from the e-mail; the session cookie
`madauth_session` is a token for the API:

```bash
curl -k -X POST -H 'Origin: https://dev.openupstream.com' -H 'content-type: application/json' https://dev.openupstream.com/auth/password/signup -d '{"email":"you@example.com","password":"a long passphrase","redirectTo":"https://dev.openupstream.com/"}'
```

```bash
curl -k -c jar -X POST -H 'Origin: https://dev.openupstream.com' -H 'content-type: application/json' https://dev.openupstream.com/auth/email/verify -d '{"email":"you@example.com","code":"<code>"}'
```

Then `POST https://dev.openupstream.com/api/v1/accounts` with that token
creates your Account; API keys come from `POST /auth/api-keys/create` with
the same cookie (scopes `openupstream:read` or `openupstream:write`).

For `oup login`, run `platform.sh` with `INITIAL_ADMIN_EMAIL` set, sign up
with that address as above, register the CLI with
`CURL_OPTIONS=-k ../madauth/register-cli.sh https://dev.openupstream.com`,
and run `platform.sh` again with the printed `CLI_CLIENT_ID` (and
`INITIAL_ADMIN_EMAIL` still set); it rolls out the control plane and
madAuth whenever their ConfigMap changed. `oup login` opens the dashboard,
which shows the approval dialog; without a browser, approve a code with the
session cookie: `POST /auth/device/lookup` and then
`POST /auth/device/approve`, each with `{"code": "<code>"}`.

Without the control plane, one pass from this machine, from `operators/`:

```bash
npx tsx scripts/reconcile-databases.ts rows.json config.json --dry-run
```

where `rows.json` is `[{ "project": …, "database": … }]` and `config.json` a
`DatabaseConfig` (storage class `topolvm-provisioner`, or `local-path` on a
single node; `layout` `single-node` for one instance per Database).

The platform Project's Databases have the same ids on every cluster. Before
the cluster id (decision 149) their WAL went to the same path in the backup
bucket on every install, archiving failed with `Expected empty archive`,
and after a Site failover the old primary could not rejoin until its pod and
PVC were deleted. A `ContinuousArchiving` condition of `False` on a
cluster installed since then is a new problem, not this one.

When done with the Hetzner dev cluster, `../dev-cluster-hetzner/down.sh`
deletes it (its README). A single node stays until you remove it:
`/usr/local/bin/k3s-uninstall.sh` on the machine deletes k3s and every
volume; remove its DNS records with `DNS_DOMAIN=<domain> ./dns.sh
--delete` for `PLATFORM_DOMAIN` and, with `DNS_NAMES='* *.s3'`, for
`CUSTOMER_DOMAIN`.

## Deploy times

`deploy-times-benchmark.sh` deploys test Services the ways customers do
(a new one, a new Variable, another image, two replicas, a worker, one
with a pre-deploy Job) and prints each deploy's steps from the control
plane's `service_deploys` (ARCHITECTURE.md, decision 177). It needs an API
key (`OUP_API_KEY`, with `OUP_API_URL` and `OUP_PROJECT`, sign-up as
above) and creates Services and a Job named `bench-*` in that Project;
`ROUNDS` repeats the cases that keep the image. The same steps, from
every deploy, are on Grafana's "Service deploys" dashboard. With the dev
cluster's staging certificate, `NODE_TLS_REJECT_UNAUTHORIZED=0` lets
`oup` connect.
