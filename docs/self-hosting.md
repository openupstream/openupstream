# Running openupstream yourself

What you need, outside this repository, to run openupstream: the tools on
your machine and the accounts, credentials and domains the platform uses.
The hosted service at openupstream.com is set up exactly this way. The
reasons for each choice are in [ARCHITECTURE.md](../ARCHITECTURE.md); the
numbers in brackets are its decisions.

Each section is written when the step was first done for real. Status of
the platform itself: it runs on development clusters (`infra/dev-cluster`),
with what the [build order](../ARCHITECTURE.md#build-order) marks as done;
no production cluster runs yet (its node setup: section 12).

Credentials never go into this repository. The scripts read them from your
machine (`~/.aws/credentials`, `~/.config/openupstream/`, the `hcloud` CLI's
context) and put them into the cluster as Kubernetes Secrets.

## 1. Tools

| Tool | For |
| --- | --- |
| Node.js 24 and npm (`nvm use` reads `.nvmrc`) | building and testing, the scripts in `operators/scripts` |
| Docker (Docker Desktop or Colima) | the control plane's tests, building images locally |
| `hcloud` | creating and deleting the Hetzner dev cluster's VMs (not needed for a single node) |
| `incus` (the client) | creating the Incus dev cluster's VMs from your machine (not needed otherwise) |
| `kubectl` | everything on the cluster |
| AWS CLI (`aws`) | the backup bucket (it speaks S3), and SES later |
| `helm` | the Helm releases on the cluster (Traefik, monitoring) |
| `jq`, `curl`, `ssh`, `openssl` | the scripts in `infra/dev-cluster`, `infra/dev-cluster-hetzner` and `infra/dev-cluster-incus` |
| `dig` | checking DNS delegations (section 5) |

On macOS: `brew install hcloud kubectl helm awscli jq`.

Then install and build the repository; the dev-cluster scripts run code
from it (`operators/scripts`, and libraries from `node_modules`). Do it
again after switching branches or pulling, and in every new git worktree,
which has no `node_modules` of its own (Node would take the packages of
the checkout above it, at another commit). `platform.sh` and the two
install scripts check it before they change anything and name the command
to run.

```bash
npm ci && npm run build
```

## 2. Container images

GitHub Actions builds the control plane, operators, dashboard and function
runner images, and the demo
apps' (`example-notes` …, decision 99), on every push and publishes them to the GitHub Container Registry of the repository's
owner (`.github/workflows/images.yml`, #55). The cluster pulls them without
credentials, so the packages must be public:

1. Push once, so that the Images workflow creates the packages.
2. Check each one without credentials: `200` is public, anything else is
   not. GitHub documents a new package as private, yet `example-worker` here
   came up public with nothing done by hand (2026-11-07), so check rather
   than assume. Set `owner` to your own in a fork, and list every image of
   the matrix in `.github/workflows/images.yml`:

   ```bash
   owner=openupstream
   for package in control-plane operators dashboard function-runner example-notes example-spa-api example-worker example-keys; do
     token=$(curl -s "https://ghcr.io/token?scope=repository:$owner/$package:pull" | jq -r .token)
     curl -s -o /dev/null -w "$package %{http_code}\n" -H "Authorization: Bearer $token" \
       -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
       "https://ghcr.io/v2/$owner/$package/manifests/main"
   done
   ```

3. For a package that is not public, open your organization's (or account's)
   **Packages**, then the package: **Package settings → Danger Zone → Change
   visibility → Public**.

In a fork, the images are `ghcr.io/<your owner>/…`; the deploy manifests and
`infra/dev-cluster/platform.sh` still say `openupstream`, so adjust them.

Other names that are ours today and need yours:

| What | Where |
| --- | --- |
| The backup bucket | `infra/dev-cluster/database-config.json` (section 4) |
| The Postgres image of each major (`postgresImages`, decision 220), pinned by digest: CloudNativePG's `standard` images; a new digest of a major is its next minor release and restarts its servers | `infra/dev-cluster/database-config.json` |
| madAuth's public URL | `MADAUTH_ISSUER` in `infra/dev-cluster/platform.sh` (on the dev cluster `http://localhost:8787`) |
| Our hostname (`console.openupstream.com`: the dashboard, madAuth under `/auth`, the API under `/api`) | decisions 67, 120 and 123; `PLATFORM_DOMAIN`, defaults in `infra/dev-cluster/lib.sh` |
| The website (`https://openupstream.com`), whose form posts to the waitlist, only with `SIGNUP=closed` | decision 215; `WEBSITE_URL` for `infra/dev-cluster/platform.sh` (section 9) |
| The customer domain (`openupstream.app`), under which Buckets are reached | decision 68; `CUSTOMER_DOMAIN`, defaults in `infra/dev-cluster/lib.sh` |

## 3. Development clusters

[infra/dev-cluster](../infra/dev-cluster/README.md) installs the platform
onto a k3s cluster with nodes in three or more Sites, or onto a single node
(#112, [ADR-0004](adr/0004-single-node-dev-cluster.md)). Either needs
sections 4 to 6 (backups, DNS, e-mail, or `MAIL=log` instead of 6), and
Kubernetes 1.33 or later: a Database gets more memory by an in-place pod
resize (the scripts install k3s 1.36).

What the platform itself takes on each machine (the operating system, k3s
and our own components); what your Databases, Buckets and containers use
comes on top:

| Machine | RAM | Disk |
| --- | --- | --- |
| Single node with `PLATFORM_LOGS=off GRAFANA=off` | about 6 GB | about 10 GB after the install, operating system included; about 30 GB once Prometheus's volume is full |
| Single node | about 8 GB | the same |
| Three Sites, each compute node, with `PROMETHEUS_REPLICAS=1 PLATFORM_LOGS=off GRAFANA=off` | about 6 GiB | about 27 GiB of the root disk, and about 17 GiB of the volume group for Databases |
| Three Sites, the third node, with the same settings | about 2 GiB | about 4 GiB |

The single-node rows are measured on a Hetzner Cloud `cpx42` with Ubuntu
24.04 (2026-11-30, ten minutes after its install, no Database of a
customer's): the platform's pods requested 6.3 GiB with everything and
4.3 GiB without Loki, Alloy and Grafana, the operating system and k3s
used about 1.6 GiB outside any pod, and the whole machine used 4.0 and
3.4 GB; 10 GB of the disk were used, 7.5 GB of that container images.
The memory to give is the requests plus what runs outside the pods, since
requested memory is not free for workloads. An older single node with
one empty Database used 25 GB of disk (decision 124).

The three-Site rows are measured on the Incus dev cluster (2026-11-30,
two days after its install, one test app left out): the platform's pods
requested 3.2 and 4.0 GiB on the compute nodes and used 1.3 and 2.2 GiB,
and the operating system and k3s used about 2 GiB on each node outside
any pod, which no request covers; the whole third node used 2.0 GiB. With
everything `monitoring.sh` installs by default, add about 2 GiB on each
compute node and 1 GiB on the third (decision 190's 4.2 GB, spread). The
Incus dev cluster's VMs are larger than this, to leave room for
workloads: 10 GiB on each compute node and 4 GiB on the third, 60 GiB of
disk each and a 40 GiB volume on each compute node, 28 GB of RAM on a
host that runs all three. Prometheus's volume (20 GiB, 15 days of
metrics) was still filling when this was measured.

The Sites are what the nodes say
([ADR-0007](adr/0007-sites-from-node-labels.md)). A Site id is
permanent (node labels, every Database, Service and Job row and Garage's
layout store it), so choose the ids once and let them claim no location
you might leave, e.g. `site-1`. Each node carries its Site's id as `topology.kubernetes.io/zone`;
the nodes of a compute Site carry `openupstream.io/compute-site=true`, those
of the default Home site also `openupstream.io/default-site=true`, every
other node the taint `openupstream.io/quorum-only=true:NoSchedule`. Only
the node setup scripts below set them, as k3s
`--node-label`/`--node-taint` flags when a node joins. A Site's human
name, e.g. `Minisforum at home`, is its description: an admin sets it on
the dashboard's "Sites & nodes" page (`/nodes`), the control plane stores
it, and it can change anytime. The install only checks them (at least two
compute Sites and three Sites, exactly one default Site) and names the
`kubectl` command for each problem. While the cluster runs, the control
plane checks the same rules: the dashboard's "Sites & nodes" page (for
madAuth's admins) marks every node that needs attention with the command
that fixes it, and an alert per rule fires after 10 minutes (decision
153). The
[infra/dev-cluster](../infra/dev-cluster/README.md#sites) README has the
details and how to move the default Site. A cluster set up before needs
the labels once:

```bash
kubectl label nodes -l 'topology.kubernetes.io/zone in (hetzner-fsn1,ovh-lim)' openupstream.io/compute-site=true
kubectl label nodes -l topology.kubernetes.io/zone=hetzner-fsn1 openupstream.io/default-site=true
```

### Hetzner Cloud: three Sites

The Hetzner dev cluster is three Hetzner Cloud VMs created and deleted per
working session (#33, #52); see
[infra/dev-cluster-hetzner](../infra/dev-cluster-hetzner/README.md).

1. In the [Hetzner Cloud Console](https://console.hetzner.cloud), create a
   project for it, e.g. `openupstream-dev`.
2. In that project, generate an API token (under **Security → API
   tokens**) with read and write access.
3. On your machine, store it in the `hcloud` CLI (it asks for the token):

   ```bash
   hcloud context create openupstream-dev
   ```

Three `cpx32` VMs cost about €0.20 an hour together, the two 40 GB volumes
of the compute VMs about €0.005; `infra/dev-cluster-hetzner/down.sh` deletes
everything `up.sh` created. `up.sh` stops at €1 a day unless `BUDGET_EUR`
says otherwise, and the costs are recorded on your machine
([README](../infra/dev-cluster-hetzner/README.md#the-daily-budget)). On a Mac,
`./reaper.sh install` there also deletes clusters left running past their
planned hours. A volume left behind by an interrupted run
shows in `hcloud volume list --selector openupstream=dev`.

### Incus: three Sites on one machine at home

Three Incus VMs on one x86_64 machine in your home network (#137); see
[infra/dev-cluster-incus](../infra/dev-cluster-incus/README.md), which
also says where its one kubeconfig is kept and how the cluster is updated,
from `main` only (decision 176). The
defaults need 28 GB of RAM visible to Linux (`free -g`; a 32 GB mini PC
with an integrated GPU shows about 28) and about 260 GB of disk, allocated
as used. Nothing needs to be reachable from the internet. Set up first on
a Minisforum UM790 Pro with Ubuntu Server 26.04 (2026-11-27).

1. Install Ubuntu Server (24.04 or 26.04, not minimized) with "Use an
   entire disk" and LVM, no encryption (it would ask for a passphrase at
   every boot), the root volume at its default of about 100 GB and the
   rest of the volume group left free, and OpenSSH. Give the machine a
   fixed address in the router (a DHCP reservation; on a Fritz!Box,
   "IPv4-Adresse dauerhaft zuweisen").
2. Log in with a key of its own, then allow sudo without a password (the
   scripts and the steps below need it) and turn password logins off:

   ```bash
   ssh-keygen -t ed25519 -f ~/.ssh/<name> -C <name>
   ```

   ```bash
   ssh-copy-id -i ~/.ssh/<name>.pub <user>@<host address>
   ```

   ```bash
   ssh -t <user>@<host address> 'echo "<user> ALL=(ALL) NOPASSWD:ALL" | sudo tee /etc/sudoers.d/90-<user> && sudo chmod 440 /etc/sudoers.d/90-<user>'
   ```

   ```bash
   ssh <user>@<host address> 'echo "PasswordAuthentication no" | sudo tee /etc/ssh/sshd_config.d/10-key-only.conf && sudo systemctl reload ssh'
   ```

3. Put its network port on a bridge, so the VMs get addresses from the
   router. Find the port's name and MAC address with `ip -br link` (e.g.
   `enp1s0`), then replace the netplan file the installer wrote
   (`/etc/netplan/00-installer-config.yaml` or `50-cloud-init.yaml`; the
   commands below use the first, put in yours) with
   `/etc/netplan/60-br0.yaml` (mode 600). The bridge takes the port's MAC
   address, so the router's reservation keeps the machine's address:

   ```yaml
   network:
     version: 2
     ethernets:
       enp1s0:
         match:
           macaddress: "<MAC address of the port>"
         set-name: enp1s0
         dhcp4: false
         dhcp6: false
         accept-ra: false
     bridges:
       br0:
         interfaces: [enp1s0]
         macaddress: "<MAC address of the port>"
         dhcp4: true
         dhcp6: true
         parameters:
           stp: false
           forward-delay: 0
   ```

   Over SSH, apply it with a way back: keep a copy of the old file, move
   it away (two files configuring the port would conflict), check the new
   one, schedule the old file's return, apply, reconnect, and only then
   cancel the return:

   ```bash
   sudo cp /etc/netplan/00-installer-config.yaml /root/00-installer-config.yaml.bak && sudo mv /etc/netplan/00-installer-config.yaml /root/ && sudo netplan generate
   ```

   ```bash
   sudo systemd-run --unit=netplan-rollback --on-active=180 sh -c "rm -f /etc/netplan/60-br0.yaml; install -m 600 /root/00-installer-config.yaml.bak /etc/netplan/00-installer-config.yaml; netplan apply"
   ```

   ```bash
   sudo systemd-run --unit=netplan-apply-br0 sh -c "sleep 2; netplan apply"
   ```

   ```bash
   sudo systemctl stop netplan-rollback.timer
   ```

4. Install Incus and give it a btrfs storage pool named `default` on a
   logical volume of its own from the free space (instant snapshots, and
   the VMs cannot fill the root filesystem). It takes 80% of the volume
   group's free space (`sudo vgs` shows it), leaving room to grow the root
   volume later. No Incus network is needed:
   the VMs use `br0`.

   ```bash
   sudo apt install incus btrfs-progs && sudo adduser $USER incus-admin
   ```

   ```bash
   sudo lvcreate -l 80%FREE -n incus ubuntu-vg && sudo incus storage create default btrfs source=/dev/ubuntu-vg/incus
   ```

   ```bash
   sudo incus profile device add default root disk path=/ pool=default
   ```

5. To run the scripts from your machine, let the host's API listen on its
   address and trust your machine's client certificate. Copying the
   certificate needs no token; it is public:

   ```bash
   brew install incus && incus remote generate-certificate
   ```

   The certificate is in `~/Library/Application Support/incus/` on macOS
   and `~/.config/incus/` on Linux:

   ```bash
   scp ~/Library/Application\ Support/incus/client.crt <user>@<host address>:/tmp/client.crt
   ```

   ```bash
   ssh <user>@<host address> 'sudo incus config set core.https_address <host address>:8443 && sudo incus config trust add-certificate /tmp/client.crt --name my-laptop && rm /tmp/client.crt'
   ```

   ```bash
   incus remote add <name> https://<host address>:8443 --accept-certificate
   ```

6. Pick two domains and add them to your router's DNS rebinding
   exceptions, as for a single node below (steps 3 and 4).
7. Run `up.sh` and `install-multi-node.sh` as the
   [infra/dev-cluster-incus](../infra/dev-cluster-incus/README.md) README
   shows, then give the three VMs DHCP reservations.

### A single-node dev cluster

One x86_64 Linux machine (Debian or Ubuntu, 26.04 included, whose AppArmor
needs `infra/apparmor`, which the script installs; about 8 to 12 GB of RAM
for the platform alone) runs the whole platform with one copy of everything, for
development only: losing it loses everything but the Databases' backups.
Nothing needs to be reachable from the internet, and no disk needs
preparing: Databases use k3s's local-path storage on the root filesystem,
not TopoLVM. A Database has no standby there, so its read URL
(`DATABASE_READ_URL`, decision 157) leads nowhere: a client gets a
name-resolution error.

1. Give the machine a fixed address in your router (a DHCP reservation):
   its DNS records point at that address. In a Tailscale network, use its
   Tailscale address instead (`NODE_ADDRESS`, in the
   [infra/dev-cluster](../infra/dev-cluster/README.md) README), which stays
   the same anyway; the cluster is then reachable from the tailnet only.
2. Make sure you can log in over SSH as root, or as a user with
   passwordless sudo, and that ports 80, 443 and 6443 are free on it.
3. Pick two domains, one for the platform's hostnames and one for the
   customer domain, each a bunny.net zone (section 5) or a name inside
   one: `home.dev.example.com` in the zone `dev.example.com` needs no new
   zone and no delegation. The scripts create the records in the zone.
4. If your router has DNS rebinding protection, which drops public
   answers that contain a private address, add both domains as exceptions
   (with Tailscale, on the resolver your tailnet devices use; MagicDNS
   forwards public names to it).
   On a Fritz!Box: **Home Network → Network → Network Settings → DNS
   Rebind Protection**, one domain per line.
5. Run `k3s-single-node.sh` and then `install-single-node.sh` with both
   domains, as the [infra/dev-cluster](../infra/dev-cluster/README.md)
   README shows.

Check from inside the network that the names resolve to the machine:

```bash
dig +short home.dev.example.com
```

## 4. Hetzner Object Storage: backups

Database backups go to Hetzner Object Storage in Nuremberg (NBG1), a location
where no Database runs, with credentials separate from the cluster's (#27).

1. In the Hetzner Console, create a **separate project** for backups, e.g.
   `openupstream-backups`, so that a leaked cluster credential cannot touch
   them.
2. In it: **Object Storage → Create bucket**, location **Nuremberg (nbg1)**,
   private. The name must be globally unique; ours is `openupstream-pg-backup`.
3. Generate S3 credentials for that project in the Hetzner Console: an
   access key and a secret key. The secret is shown only once.
4. Store them as the AWS CLI profile `openupstream-backup` in
   `~/.aws/credentials` (keep that file private, `chmod 600`):

   ```ini
   [openupstream-backup]
   aws_access_key_id = <access key>
   aws_secret_access_key = <secret key>
   ```

5. Check that the bucket is reachable:

   ```bash
   aws --profile openupstream-backup --endpoint-url https://nbg1.your-objectstorage.com s3 ls
   ```

6. Put your bucket's name into `infra/dev-cluster/database-config.json`
   (`backup.bucket`).

`infra/dev-cluster/operators.sh` copies the profile into the cluster as the
Secret `openupstream-system/backup-s3`.

Every cluster may use the same bucket: each archives into a folder named
after its cluster id (`clusterId` in `openupstream-system/cluster-layout`,
generated at install, #149), so the dev clusters, a reinstall and
production never meet. Install production with `CLUSTER_ID=production` for
a folder you recognise.

### Save the key-encryption key

The Database backups do not hold the key that makes the control plane's
Database readable (`secrets-kek`, generated by `platform.sh`). On a cluster
you keep, save it outside the cluster right after the install: without it a
restore reads no Secret and no Key, and what customers encrypted with their
Keys is lost for good. The dashboard asks for it: whoever has madAuth's
role `admin` sees a task on every page until one admin has saved the key,
which the Platform page shows together with its SHA-256 (decision 180).
A second copy as an encrypted file, where to keep the copies and the
monthly check are in
[runbooks/recover-control-plane.md](runbooks/recover-control-plane.md).

## 5. bunny.net: DNS

All of openupstream's DNS zones are on bunny.net DNS, whose health checks
drop a failed Site from the ingress records (#32, #34). cert-manager also
uses it for DNS-01 certificate challenges (#69).

The development cluster gets its own subdomains, delegated to bunny.net, so
each session can point records at its VMs while the parent domains stay
where they are (#70): one for our own hostnames, ours
`dev.openupstream.com`, and one under the customer domain for the Buckets,
ours `dev.openupstream.app`. A third, ours `test.openupstream.com`, stands
in for a customer's own zone when trying custom domains, since hostnames in
the other two cannot be claimed (#85). Both parent domains are registered and served
by domaindiscount24. Do steps 2 to 4 once per subdomain.

1. Create an account at [bunny.net](https://bunny.net), then **Billing**:
   top up the balance right away. DNS zones and queries are free, but every
   account pays a minimum of $1 a month from a prepaid balance, and top-ups
   start at $10. The account starts as a 14-day free trial; when it ends
   without a balance, bunny.net disables the account, its zones stop
   resolving, and their data is deleted 14 days later. $10 lasts about ten
   months: set a reminder to top up again, or turn on auto-recharge under
   **Billing**.
2. **DNS → Add DNS Zone**: enter the subdomain itself, e.g.
   `dev.openupstream.com`. Leave it empty; the scripts create the records.
   bunny.net's nameservers are `kiki.bunny.net` and `coco.bunny.net`.
3. At the DNS provider of the parent domain, delegate the subdomain with two
   NS records. Do not change the parent domain's own nameservers.

   | Name | Type | Value |
   | --- | --- | --- |
   | `dev` | NS | `kiki.bunny.net.` |
   | `dev` | NS | `coco.bunny.net.` |

   At domaindiscount24: open the domain, **DNS settings → Create new
   subdomain** with `dev`, then **Edit** on the new `dev.<domain>` row and
   enter the two nameservers. Leave the **Whois / Nameserver** tab alone: it
   moves the whole domain.
4. Check the delegation (it can take as long as the parent's NS TTL, a few
   hours at most); both bunny.net nameservers should be listed:

   ```bash
   dig +short NS dev.openupstream.com
   ```

5. **Account Settings → API**: copy the API key into a file only you can
   read. It gives access to the whole bunny.net account, so keep it out of
   shell history and the repository:

   ```bash
   mkdir -p ~/.config/openupstream && touch ~/.config/openupstream/bunny-api-key && chmod 600 ~/.config/openupstream/bunny-api-key
   ```

   Then paste the key into that file with an editor.

**DNS hosting for customers** (decision 246, optional) needs
more, and stays off without it: the dashboard then has no DNS section, and
`oup dns` says that DNS hosting is not set up.

1. Two nameserver names in domains kept only for this, better under two
   top-level domains, ours `ns1.oupdns.net` and `ns2.oupdns.eu`. Make a
   zone for each domain at bunny.net (**DNS → Add DNS Zone**) with these
   records, TTL one hour (decision 267):

   | Zone | Name | Type | Value |
   | --- | --- | --- | --- |
   | `oupdns.net` | `ns1` and `*.ns1` | A, AAAA | the addresses of `kiki.bunny.net` |
   | `oupdns.eu` | `ns2` and `*.ns2` | A, AAAA | the addresses of `coco.bunny.net` |
   | both | the domain itself | TXT | `v=spf1 -all` |
   | both | `_dmarc` | TXT | `v=DMARC1; p=reject` |

   `dig +short A kiki.bunny.net` prints an address, `AAAA` the IPv6 one.
   Look now and then whether they are still the same: bunny.net does not
   promise it. The TXT records say that the domains send no e-mail.

   Then set `kiki.bunny.net` and `coco.bunny.net` as the nameservers of
   both domains at the registrar. At domaindiscount24: open the domain,
   **Whois / Nameserver**, type **External nameserver**, **Save changes**.
   Glue records are not needed, since the domains' nameservers are
   bunny.net's own names.

   No customer's domain resolves while the names do not, so have both
   domains renew automatically, and switch on the registry lock where the
   registrar has one.
2. A second bunny.net API key, limited to DNS zones: **Account → Scoped API
   keys → Create API Key**, with the permissions `DnsZone.Read`,
   `DnsZone.Create`, `DnsZone.Update` and `DnsZone.Delete` for **All**
   zones (creating one cannot be limited to chosen zones). bunny.net shows
   the key once. Keep it in a file only you can read:

   ```bash
   touch ~/.config/openupstream/bunny-dns-key && chmod 600 ~/.config/openupstream/bunny-dns-key
   ```

   Then paste the key into that file with an editor. Limited to all zones,
   it reaches those of step 1 too; the operator leaves them alone, since
   their nameservers are not the installation's names.

   Such a key always has an expiry date, and bunny.net sends an e-mail
   before it. After it zones keep answering, but no change to them is
   published any more. Before then make a new one (**Clone** in the key's
   menu), put it into the file, and run `platform.sh` as in step 3.
3. `DNS_NAMESERVERS=ns1.oupdns.net,ns2.oupdns.eu` for
   `infra/dev-cluster/platform.sh`, on every run: it hands the names to the
   control plane and installs the DNS operator with the key. A run without
   it switches DNS hosting off and leaves the zones at bunny.net as they
   are.
4. Check the names from outside; each command should print an address of
   bunny.net's, the second through the wildcard:

   ```bash
   dig +short A ns1.oupdns.net
   ```

   ```bash
   dig +short A anything.ns1.oupdns.net
   ```

   Then bring a domain of your own that nothing depends on, with
   `oup dns add <domain>`, before a customer does.

The operator changes only zones whose nameserver names are these. Its log
lists under `unknown` zones with these names that the control plane does
not have, for example after restoring its Database: they keep answering
until you delete them at bunny.net.

The production zones (`openupstream.com` for our own services, #67, and the
customer domain `openupstream.app`, #68) move to bunny.net entirely when the
production servers exist; that part is written then.

### Mail's DKIM records

Only for an installation that is to offer Mail (off by default).
Take a domain used for nothing else, ours
is `oupmail.net`, with its zone at bunny.net, and install with it:

```bash
MAIL_HOST_DOMAIN=oupmail.net ./platform.sh
```

The control plane then makes its two DKIM keys and shows their records to
madAuth's admins on the dashboard's Platform page, under "Mail": two TXT
records, `*.oup1.dkim` and `*.oup2.dkim`. Add both to the zone, and check
that the page says "found". Later installs need `MAIL_HOST_DOMAIN` again:
without it Mail is off, and what is there stays.

### Mail's nodes

Mail leaves from an IPv4 address used for nothing else, on a node of a
compute Site. Its provider must allow outgoing port 25 (Hetzner Cloud
blocks it until you ask), and its reverse DNS name must resolve back to
the address. One node is enough; with two, new Accounts' mail leaves from
an address of its own (decision 243). Add the address to the node's
network configuration, then label the node with its pool, the address and
the reverse DNS name:

```bash
kubectl label node <node> openupstream.io/mail-pool=main openupstream.io/mail-address=203.0.113.5 openupstream.io/mail-hostname=out1.site1.oupmail.net
```

A second node gets `openupstream.io/mail-pool=probation`. Run
`platform.sh` again: it installs a sender for each labelled pool and, on
those nodes, the agent that makes its mail leave from that address and
leads port 25 of it to the sender (decisions 257 and 265). Check that the sender names the address:

```bash
kubectl -n openupstream-system logs deployment/mail-sender-main --tail=5
```

Bounces and complaints come back to port 25 of the same addresses, so
incoming port 25 must be open too, at the provider's firewall and on the
node. In the zone of `MAIL_HOST_DOMAIN`, set for the host `bounce` an MX
record per mail address, to its reverse DNS name, and one SPF record that
lists them all:

```text
bounce.oupmail.net.  MX   10 out1.site1.oupmail.net.
bounce.oupmail.net.  TXT  "v=spf1 ip4:203.0.113.5 -all"
```

From a machine outside, `nc out1.site1.oupmail.net 25` greets with
"bounces and complaints only". Complaint feedback loops of mailbox
providers are registered with the address `fbl@bounce.oupmail.net`.

An Account with too many bounces or complaints is paused by itself
(decision 266). You get the alert `MailAccountPaused`; the Platform page,
under "Accounts that send", shows its rates, lifts the pause and sets a
send limit of its own. A new Account sends to at most 200 recipients in 24
hours until it is out of probation, your own Accounts too, so raise or
move those you trust there. The owners' e-mails need `MAIL` (section 6).

## 6. Amazon SES: madAuth's e-mails

madAuth's e-mails (address confirmation, password reset, sign-in link) go out through
Amazon SES in an EU region, sent by the madAuth sidecar (#66). Ours: region
`eu-central-1` (Frankfurt), domain `openupstream.com`, sender
`no-reply@openupstream.com`. Route 53 is not needed; the records go wherever
the domain's DNS is (ours: domaindiscount24).

1. **Verify the domain.** In the SES console, in your EU region:
   **Configuration → Identities → Create identity → Domain**, e.g.
   `openupstream.com`.
   - Tick **Use a custom MAIL FROM domain** and enter only the label,
     `mail` (the console appends the domain). Behavior on MX failure: **Use
     default MAIL FROM domain**.
   - **Advanced DKIM settings**: **Easy DKIM**, **RSA_2048_BIT**, DKIM
     signatures enabled, and **Publish DNS records to Route53 unticked**
     (in both places it appears).
2. **Add the records SES shows** at your DNS provider (at domaindiscount24:
   **Create new subdomain** with the name part, then **Edit** for the type
   and value):

   | Name | Type | Value |
   | --- | --- | --- |
   | three `<token>._domainkey` | CNAME | `<token>.dkim.amazonses.com` |
   | `mail` | MX | `10 feedback-smtp.<region>.amazonses.com` |
   | `mail` | TXT | `v=spf1 include:amazonses.com ~all` |
   | `_dmarc` | TXT | `v=DMARC1; p=none;` (add `rua=mailto:<you>` for reports) |

   SES shows the identity as **Verified** once it finds them, usually
   within minutes. Check from the command line:

   ```bash
   aws sesv2 get-email-identity --email-identity openupstream.com --region eu-central-1 --query '{verified:VerifiedForSendingStatus,dkim:DkimAttributes.Status,mailFrom:MailFromAttributes.MailFromDomainStatus}'
   ```

3. **Leave the sandbox.** A new SES account, per region, only sends to
   verified addresses: **Account dashboard → Request production access**.
4. **A key that can only send.** An IAM policy that allows sending only
   through this identity and only as the sender, and an IAM user with just
   that policy. With an admin profile on your machine, save the policy as
   `ses-send-policy.json` (put your account ID and region in):

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Action": ["ses:SendEmail", "ses:SendRawEmail"],
       "Resource": "arn:aws:ses:eu-central-1:<account id>:identity/openupstream.com",
       "Condition": { "StringEquals": { "ses:FromAddress": "no-reply@openupstream.com" } }
     }]
   }
   ```

   ```bash
   aws iam create-policy --policy-name openupstream-ses-send --policy-document file://ses-send-policy.json
   ```

   ```bash
   aws iam create-user --user-name openupstream-ses
   ```

   ```bash
   aws iam attach-user-policy --user-name openupstream-ses --policy-arn arn:aws:iam::<account id>:policy/openupstream-ses-send
   ```

   The access key goes straight into the profile `openupstream-ses`,
   without showing on screen:

   ```bash
   read -r KEY_ID SECRET <<< "$(aws iam create-access-key --user-name openupstream-ses --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text)" && aws configure set aws_access_key_id "$KEY_ID" --profile openupstream-ses && aws configure set aws_secret_access_key "$SECRET" --profile openupstream-ses && aws configure set region eu-central-1 --profile openupstream-ses; unset KEY_ID SECRET
   ```

5. `infra/dev-cluster/platform.sh` copies this profile into the cluster as
   the Secret `madauth-ses`, which the madAuth sidecar sends with
   (`MAIL=ses`, the default there), and the control plane too, for
   invitations into an Account (decision 142) and for the waitlist's
   e-mails when sign-up is closed (section 9). Both send as the same
   address, so the policy needs nothing more. Without e-mail
   (`MAIL=log`) the invitations' links are only in the control plane's
   log.
6. **Send a test mail** with that profile, then check the headers (in
   Gmail: **Show original**) for SPF, DKIM and DMARC **PASS**:

   ```bash
   aws sesv2 send-email --profile openupstream-ses --region eu-central-1 --from-email-address no-reply@openupstream.com --destination ToAddresses=<you> --content 'Simple={Subject={Data="SES test"},Body={Text={Data="Sent with the send-only key."}}}'
   ```

## 7. npm: the SDK and the CLI

`@openupstream/sdk` and `@openupstream/cli` are published from GitHub
Actions without a token (#80). Only needed by whoever publishes them;
using them needs nothing. Steps 2 to 4 are once per package (`sdk`, then
`cli`; the CLI needs the SDK version it depends on on npm first).

1. **An npm account** with two-factor authentication, and an
   **organization** `openupstream` (free plan, public packages) at
   <https://www.npmjs.com/org/create>.
2. **The first version by hand**, since trusted publishing can only be set
   up for a package that exists. From a clean checkout of the release
   commit:

   ```bash
   npm login
   ```

   ```bash
   npm ci && npm run build -w sdk && npm publish -w sdk
   ```

   For the CLI, `npm run build -w sdk -w cli && npm publish -w cli`.

3. **On GitHub**, in the repository's settings:
   - an **Environment** `npm-release` with, under deployment branches and
     tags, only the tag patterns `sdk-v*` and `cli-v*` (no required
     reviewers since decision 238);
   - **tag rulesets** "sdk release tags" for `refs/tags/sdk-v*` and "cli
     release tags" for `refs/tags/cli-v*` that restrict creation, update
     and deletion, bypassed only by repository and organization admins and
     the GitHub App of the security updates (below);
   - a **branch ruleset** "main merge queue" for the default branch, with
     no bypass: **Require merge queue** (squash, a group merges when all
     its checks pass) and **Require status checks to pass** with the CI
     workflow's four jobs `build`, `typecheck`, `test` and
     `function-runner` (ARCHITECTURE.md, decision 184);
   - under General, **Allow auto-merge**: `gh pr merge` queues a pull
     request through it, and fails with "Auto merge is not allowed for
     this repository" without it. A pull request is still queued only
     when someone asks for it; asked for before its checks have passed,
     it is queued once they have.
4. **Trusted publishing**: on the package's page on npmjs.com, **Settings →
   Trusted publisher → GitHub Actions**: organization `openupstream`,
   repository `openupstream`, workflow `sdk-release.yml` (for the CLI
   `cli-release.yml`), environment `npm-release`, allowed action **npm
   publish**. Then, under
   **Publishing access**, require two-factor authentication and disallow
   tokens, so only the workflow can publish.
5. Later versions: a `sdk-v<version>` or `cli-v<version>` tag
   (sdk/README.md and cli/README.md, "Releasing").

### Security updates

`.github/workflows/security-updates.yml` merges Dependabot's compatible
security updates and releases the packages they affect (ARCHITECTURE.md,
decision 238). It does nothing until this is set up, once:

1. In the repository's settings under **Advanced Security**: **Dependabot
   alerts** and **Dependabot security updates** on.
2. A **GitHub App** without a webhook, installed on this repository only,
   with the repository permissions Contents, Issues, Pull requests and
   Workflows (read and write), Actions, Checks and Dependabot alerts
   (read).
3. The repository **variable** `SECURITY_UPDATES_CLIENT_ID` with the App's
   client ID, and an **Environment** `security-updates` that only the
   branch `main` may use, with a private key of the App as the **secret**
   `SECURITY_UPDATES_PRIVATE_KEY`.
4. The App in the bypass list of both tag rulesets.

Try it with **Actions → Security updates → Run workflow** and "Only say
what it would do", or from a checkout:

```bash
DRY_RUN=1 node scripts/security-updates/run.mjs
```

What it leaves to a person, and why, is in the run's log. A run fails, and
GitHub mails about it, when a release does not arrive on npm within an hour
or a release pull request cannot merge.

## 8. Sign-in: the CLI and the sign-in methods

`oup login` signs in with madAuth's device authorization grant (ARCHITECTURE.md,
decision 87), as a client an admin registers once per madAuth:

1. Make yourself madAuth's first admin: set `INITIAL_ADMIN_EMAIL` to your
   address (`infra/dev-cluster/platform.sh` passes it to madAuth), sign up
   or sign in with it and confirm the address. As an admin you also get
   the dashboard's "Sites & nodes" page, with how full each node is and
   what each Project requests and uses (decision 183), and, read-only, its
   "Platform" page: the platform's own Databases and components, how each
   is and in which Site it runs (decision 164).
2. Register the client; it asks for your e-mail and password, so neither
   ends up in the shell history:

   ```bash
   infra/madauth/register-cli.sh https://console.openupstream.com
   ```

   It prints `CLI_CLIENT_ID=mc_…`. An admin with a second factor, as
   everyone has after step 5, adds the client in the browser instead, as
   the script's header shows.
3. Set `CLI_CLIENT_ID` for the control plane (`platform.sh` takes it from
   the environment) and roll it out. `GET /v1/login` then answers, and
   `oup login --api https://console.openupstream.com/api` works: it opens
   the dashboard, which shows the approval dialog.

The console offers passkeys, the authenticator app, the e-mail link,
e-mail & password and, once you add them, Google and GitHub (ARCHITECTURE.md,
decision 222). Every sign-in but a passkey's asks for a second factor, a
passkey or the app, which each user sets up at their first sign-in after
the switch. madAuth keeps which methods are on in its database, so
`platform.sh` gives it only what they need: `PASSKEY_RP_ID`, the platform
domain, and the e-mail link's `email.send_signin_link` among the sidecar's
webhook events. Passkeys belong to that host for good: moving the console
to another host later locks out the users who sign in with a passkey alone
until an admin resets their sign-in. Register the CLI first (step 2 signs
in with a password alone), then:

4. **Optionally, Google and GitHub.** Each needs an OAuth app of your own,
   with `https://<your platform domain>/auth/providers/<google|github>/callback`
   as its redirect URI (madAuth's `docs/server.md`, "Google Cloud Console
   setup" and "GitHub OAuth App setup"; for GitHub untick "Expire user
   access tokens"). Create it and its client secret yourself, then in the
   dashboard, as an admin, open "Sign-in providers" (next to "Platform"),
   add the provider with its client ID and secret, and switch it on with
   the second factor `required` (step 5 sets that too). The
   secret goes into madAuth's database, encrypted, and nowhere else.
5. **Switch the methods on**, with an API key of yours: in the dashboard,
   your menu, "API keys", create one with the scopes
   `madauth:settings:read` and `madauth:settings:write`, and paste it when
   the script asks:

   ```bash
   infra/madauth/sign-in-methods.sh https://console.openupstream.com
   ```

   It sets the methods above and prints what the sign-in dialog now offers,
   which `curl https://console.openupstream.com/auth/config` shows too.
   Delete the key afterwards. Run it again after adding a provider: it
   switches Google and GitHub on once they are added, and gives every
   provider that is on a required second factor. Before the first admin
   exists, madAuth's setup token from its log works in place of the key.
6. **Sign in again** and set up a passkey or the app when asked; your menu,
   "Sign-in methods", adds more and shows the recovery codes left. A user
   who lost every second factor needs an admin, who resets their sign-in
   with madAuth's `POST /auth/admin/sign-in/reset` (`{"email": …}`, with an
   admin API key with the scope `madauth:sign-in:reset`); check that the
   request comes from them first, since the address alone then gets the
   account back.

## 9. Sign-up and the waitlist

Sign-up is **open by default**: anyone who reaches your madAuth can create
a user, and with no billing service every Account may create Resources.
To keep it that way, set nothing: `platform.sh` runs with `SIGNUP=open`,
and the sidecar lets every new user in (ARCHITECTURE.md, decision 86).

To close it, as the hosted service does until it can invoice:

1. **Have a website with the waitlist's form.** The form, the privacy
   notice and the Impressum are pages of `website/` (decision 215), served
   from a Bucket of an ordinary Project: section 11 for the hosted
   service; for another installation, a Project, a Bucket and a Route on
   its default Domain, and the site built with
   `CONSOLE_URL=https://<your platform domain>` and `IMPRINT_FILE` (who runs
   the service, a postal address, an e-mail address; § 5 DDG) and deployed
   with `oup site deploy` (`website/README.md`). Read the privacy notice
   (`website/src/pages/privacy.astro`), which covers the website, the
   waitlist and the console, and change what is not true for you, such as
   the providers it names and how long your logs and backups are kept.
   `platform.sh` passes `WEBSITE_URL` to the control plane with sign-up open
   too: the dashboard then links that notice and the Impressum on every
   page (decision 226).
2. **Run `platform.sh` with sign-up closed**, your own address allowed so
   you can still create users:

   ```bash
   SIGNUP=closed WEBSITE_URL=https://example.com SIGNUP_ALLOW=you@example.com ./platform.sh
   ```

   `WEBSITE_URL` is the website of step 1; the waitlist's pages and
   e-mails link to its privacy notice and Impressum.
   `SIGNUP_ALLOW` takes addresses and `@domains`, comma-separated, and an
   address an owner invited into an Account may sign up too (decision
   142), so your team needs no entry: sign up yourself and invite them
   from the Account page. madAuth now refuses everyone else, with a message that points to
   `$WEBSITE_URL/waitlist/`, whose form posts to the control plane at
   `https://$PLATFORM_DOMAIN/waitlist` (double opt-in, through SES as in
   section 6; `MAIL=log` writes the confirmation links to the control
   plane's log instead). The website asks `GET /api/v1/signup` and shows
   "Join the waitlist" instead of "Create an account". `platform.sh` rolls
   out madAuth and the control plane when their settings changed.
3. **Check it**: a sign-up with another address is refused, the website
   offers the waitlist, and `curl https://$PLATFORM_DOMAIN/api/v1/signup`
   says `closed`; confirm an address of your own with the link it mails
   you.

To open sign-up again, run `platform.sh` with `SIGNUP=open`: it removes the
waitlist's route, and the website offers "Create an account" within a
minute, with no new deploy. The addresses stay in the table `waitlist` of
the control plane's Database: write to the confirmed ones once, then
delete them, as the privacy notice promises.

Installations from before decision 215 had the waitlist at a host of its
own (`WAITLIST_DOMAIN`): `platform.sh` deletes its certificate, and its
DNS record is removed with
`DNS_DOMAIN=<that host> DNS_NAMES=@ infra/dev-cluster/dns.sh --delete`,
unless the website now uses that host.

## 10. Monitoring: alerts and the dead man's switch

The platform watches itself with Prometheus, Alertmanager, Grafana and Loki
(ARCHITECTURE.md, "Observability and customer logs"; decisions 106 and 107),
installed by `infra/dev-cluster/monitoring.sh` as a step of every install:
the control plane reads its Prometheus for what Resources use, for
metering and for storage auto-grow (decision 124). Without `ALERT_EMAIL` it
collects and evaluates but sends nothing, and the steps below are not
needed. A dev cluster short of memory can run one Prometheus, no Loki and
Alloy, or no Grafana (`PROMETHEUS_REPLICAS=1`, `PLATFORM_LOGS=off`,
`GRAFANA=off`; decision 190, infra/dev-cluster/README.md); production keeps
all of them. With it, alerts go by e-mail through
SES; a dead man's switch at healthchecks.io notices when no alert can be
sent at all.

1. **SES.** Alertmanager sends through SES's SMTP interface with the same
   send-only key as madAuth (section 6), so nothing new is created there:
   the script derives the SMTP password from the key in the profile
   `openupstream-ses` and writes it straight into the cluster. The sender is
   `no-reply@openupstream.com`, which the key's policy allows. While the SES
   account is in its sandbox, the recipient must be a verified address too.
2. **healthchecks.io.** Create an account at https://healthchecks.io (EU
   hosted, free for a few checks) and a check per cluster, e.g.
   `openupstream-dev`, with **Period 1 minute** and **Grace 5 minutes**,
   notifying you by e-mail. Alertmanager pings it every minute with the
   always-firing `Watchdog` alert; when the pings stop, healthchecks.io
   mails you. It receives the alert's labels, never customer data. Copy the
   check's ping URL and save it from the clipboard, so it does not show on
   screen:

   ```bash
   install -m 600 /dev/null ~/.config/openupstream/healthchecks-ping-url-dev
   ```

   ```bash
   pbpaste > ~/.config/openupstream/healthchecks-ping-url-dev
   ```

3. **Install** again, with the address alerts go to:

   ```bash
   ALERT_EMAIL=you@example.com ./monitoring.sh
   ```

4. **Check it**: the check at healthchecks.io turns green within a minute.
   Grafana is at `kubectl -n monitoring port-forward
   svc/kube-prometheus-stack-grafana 3000:80`, user `admin`, with the
   password the script prints how to read.

## 11. The website

Only for the hosted service: `website/` is `openupstream.com`, with pages
that name its hostnames. It is a Bucket of an ordinary Project behind a
Route, with the waitlist's form, the privacy notice and the Impressum as
pages of its own (ARCHITECTURE.md, decisions 130 and 215); it offers the
waitlist or sign-up from what `GET /api/v1/signup` of
`console.openupstream.com` answers. Unlike the sections above, these steps
were written with the change and have not been done for the hosted
service yet; correct them when they are.

1. **A Project and a Bucket**, signed in as a Member of an Account of
   yours that may create Resources:

   ```bash
   oup project create website --link
   ```

   Create a Bucket on the dashboard's Project page; its name is unique
   across all Projects. `oup project list` shows the Project's id.
2. **Point the host at the compute nodes**, as A records in the bunny.net
   zone (a zone's apex takes no CNAME), with the cluster's KUBECONFIG:

   ```bash
   DNS_DOMAIN=openupstream.com infra/dev-cluster/dns.sh
   ```

3. **Claim the host** on the dashboard's Project page (Domains), publish
   the TXT record it names at `_openupstream.openupstream.com` in the
   bunny.net zone, and verify.
4. **Add a Route** for `/` to the Bucket, without SPA fallback. The Domain
   gets a certificate of its own with it.
5. **On GitHub**, in the repository's settings: the variables
   `WEBSITE_PROJECT` (the Project's id), `WEBSITE_BUCKET` and
   `WEBSITE_IMPRINT` (the Impressum's text: who runs the service, a postal
   address, an e-mail address; § 5 DDG); an Environment `website` that
   accepts only the branch `main`, with the secret `WEBSITE_API_KEY`, an
   API key of that Member with the scope `openupstream:write`. Create the
   key in madAuth and paste it into the secret's field; it is shown once.
6. **Deploy**: run the workflow "Website" by hand once (Actions → Website →
   Run workflow). From then on it runs on every merge to main that changes
   the site.
7. **Close sign-up** as in section 9, with `WEBSITE_URL=https://openupstream.com`.
8. **Check it**: `https://openupstream.com/` shows the website with "Join
   the waitlist", `/waitlist/` the form posting to the console, and a path
   the site does not have a 404.

   ```bash
   curl -sI https://openupstream.com/ | head -1
   curl -s https://openupstream.com/waitlist/ | grep -c 'action="https://console.openupstream.com/waitlist"'
   curl -s https://console.openupstream.com/api/v1/signup
   ```

## 12. Production servers

Three servers at three providers (ADR-0028), ordered by hand and set up by
`infra/node/setup-nodes.sh` (decision 271). Run on three
Hetzner Cloud VMs with Ubuntu 24.04 (2026-12-31): the whole setup, a second
run, a server restarted, and rules taken out because nothing confirmed them.
Not run yet: servers at three providers, and swap on a partition.

1. **Order** x86_64 servers, not ARM, with Ubuntu Server 24.04 and a public
   IPv4 address each. Two compute servers with 16 GB or more, a third with
   4 GB. Before customers' data goes on them, sign each provider's data
   processing agreement (Art. 28 GDPR).
2. **Partition the compute servers.** Providers' images give the whole disk
   to the system, so install from Ubuntu's ISO in the provider's console,
   with a custom layout:

   | Partition | Size | Format |
   | --- | --- | --- |
   | `/` | the rest | ext4 |
   | for the Databases | 60 GB | leave unformatted |
   | for swap | 4 GB | leave unformatted |

   Choose "Install OpenSSH server". The third server takes the provider's
   image as it is.
3. **Log in with your key.** `ssh-copy-id <user>@<address>`, then
   `ssh <user>@<address>` once per server, which also records its host key:
   compare it with the one the provider's console shows. The script switches
   password logins off. A user other than root needs `sudo` without a
   password. Ubuntu's installer also makes an unencrypted swap file, which
   the script refuses: `sudo swapoff /swap.img`, take its line out of
   `/etc/fstab` and delete the file.
4. Give each server a hostname of its own (`hostnamectl set-hostname`): it
   becomes the node's name.
5. **Settings.** Copy the example out of the repository and fill it in;
   `lsblk` on each compute server shows the partitions' names:

   ```bash
   mkdir -p ~/.config/openupstream && cp infra/node/servers.env.example ~/.config/openupstream/production.env
   ```

6. **Run it.** It checks all three servers first and refuses a partition
   that is not empty:

   ```bash
   SETTINGS=~/.config/openupstream/production.env infra/node/setup-nodes.sh
   ```

   It prints the round-trip times between the servers: more than 10 ms
   between the two compute servers is too far. Run again, it applies the
   settings again and leaves k3s alone.
7. **The Kubernetes API** is closed from outside. The script prints the
   `ssh -N -L …` command for the tunnel and the `KUBECONFIG` to use with it.
8. Install the platform with `CLUSTER_ID=production`,
   `CLUSTER_ISSUER=letsencrypt`, `PLATFORM_DOMAIN` and `CUSTOMER_DOMAIN` set
   ([infra/dev-cluster](../infra/dev-cluster/README.md)). First settle where
   the backups go (ARCHITECTURE.md, Open question 55).

If the firewall shuts SSH out, wait two minutes: rules that no new
connection confirmed are taken out again, back to the last confirmed ones.
After that, the provider's console
is the way in: `nft delete table inet openupstream`.

## Coming with build step 2

- **No payment method needed** when you run openupstream yourself: leave
  `NEW_ACCOUNT_HOLDS` empty (the default) and every Account may create
  Resources (ARCHITECTURE.md, decision 78). Your own rules can place and
  lift Holds through the internal API (`BILLING_CALLERS`).
- **Mollie** and **lexoffice**, for the hosted service only: its private
  billing service (#77) takes the payment method an Account needs and the
  payments (#65, #74), and issues the invoices. Its deployment is
  described in its own, private repository; the Mollie and lexoffice
  account setup below has not moved there yet.
  In the Mollie profile, switch on the methods that create a mandate
  (#75): cards (with Apple Pay and Google Pay), PayPal and Pay by Bank,
  plus SEPA Direct Debit, without which Pay by Bank yields no mandate.
  PayPal connected before January 2025 may need connecting again for
  recurring payments.
- The production DNS zones and public hostnames.
- **Storage on the compute servers**: TopoLVM needs the LVM volume group
  `openupstream` on each compute server, made from its NVMe with
  `infra/topolvm/vgcreate.sh <device>` before TopoLVM is installed
  (`infra/topolvm/values.yaml`). The two NVMe disks are mirrored
  (software RAID 1) in two parts, a small one for the operating system and
  the rest left empty for the volume group (ARCHITECTURE.md, decision
  118); the device is that second `/dev/md…`. On a VPS it is an empty
  partition (section 12), and `infra/node/setup-nodes.sh` runs the script.
- **Kernel settings on every server**, the quorum server included
  (ARCHITECTURE.md, decision 205): before installing k3s, run
  `infra/node/sysctl.sh` on each server as root (`ssh root@<server> bash -s
  <infra/node/sysctl.sh`). It raises the inotify limits
  (`fs.inotify.max_user_instances` 8192, `fs.inotify.max_user_watches`
  524288, keeping a higher value the server already has) in
  `/etc/sysctl.d/90-openupstream-node.conf` and applies them at once;
  with Ubuntu's 128 instances, following a pod's logs (`kubectl logs -f`,
  `oup logs -f`) fails with "too many open files" once a node runs many
  pods. The dev cluster scripts run it on every node.
- **Swap on the compute servers** (ARCHITECTURE.md, decision 193): when
  installing the operating system, give each NVMe disk a swap partition
  outside the RAID, each an eighth of the server's memory (8 GB on 64 GB:
  a quarter in all), left empty. Before installing k3s, run
  `infra/swap/setup.sh <partition> <partition>` on the server as root
  (e.g. `ssh root@<server> bash -s -- /dev/nvme0n1p3 /dev/nvme1n1p3
  <infra/swap/setup.sh`). It encrypts both with a new random key at every
  boot, uses them at the same priority, and turns on the kubelet's
  swap setting (`NoSwap`, and an eviction threshold of 100 MiB available
  memory, decision 204; the swap agent gives customers' gVisor pods
  their swap); it refuses a partition that is not empty. On a server where
  k3s already runs, it restarts k3s once.
