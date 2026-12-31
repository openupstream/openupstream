#!/usr/bin/env bash
# Creates a throwaway three-Site k3s cluster on Hetzner Cloud for one working
# session (ARCHITECTURE.md decisions 33 and 52). Install the platform on it
# with ../dev-cluster/install-multi-node.sh; destroy it with down.sh.
#
# Cloud locations stand in for the Sites. By default the nodes carry
# production's Site ids, so the platform's data looks like production's
# (SITES and LOCATIONS, space-separated, choose others; the first two are
# the compute Sites):
#
#   hetzner-fsn1  fsn1  compute Site, the default Site
#   ovh-lim       hel1  compute Site (stand-in; Hetzner Cloud has no Limburg)
#   netcup-nbg    nbg1  no compute Site, tainted openupstream.io/quorum-only
#
# The node setup is the only place that labels the nodes (ADR-0007): the
# compute nodes join with openupstream.io/compute-site=true (the first also
# openupstream.io/default-site=true), the third with the taint
# openupstream.io/quorum-only=true:NoSchedule. install-multi-node.sh only
# checks them. An admin names each Site on the dashboard's "Sites & nodes"
# page. k3s sets labels only when
# a node first registers: a node that already runs k3s keeps its own.
#
# Each compute node gets a Hetzner Cloud Volume as its LVM volume group
# `openupstream`, where TopoLVM puts the Databases' volumes (infra/topolvm);
# on the real servers it is their NVMe.
#
# Several clusters can exist at once, one per branch (decision 208): NAME
# (e.g. pr-212, after the pull request) is part of every resource's name
# and label, and of the domains to install with, so sessions that work at
# the same time never touch each other's cluster. Without NAME it is the
# one cluster `oup-dev` on the default domains.
#
# It costs money: HOURS (2 by default) is how long the cluster is planned to
# run. budget.sh reserves them from the day's budget before anything is
# created, and refuses when they do not fit (decision 261).
#
# Needs: hcloud with an active context, kubectl, ssh, curl, openssl, jq.
# Writes: .state/ (SSH key, k3s token, kubeconfig, the name), gitignored;
# it is this checkout's, so delete the cluster from the checkout that made it.
set -euo pipefail

cd "$(dirname "$0")"
STATE=.state
NAME=${NAME:-}
# A label value and a server name: at most 63 characters with the prefix
# and the Site in front and behind, ending in a letter or digit.
[[ -z $NAME || ( $NAME =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ && ${#NAME} -le 30 ) ]] ||
  { echo "NAME takes up to 30 lowercase letters, digits and hyphens, e.g. pr-212" >&2; exit 1; }
PREFIX=${PREFIX:-oup-dev${NAME:+-$NAME}}
# Every resource carries both labels: the first finds all dev clusters, the
# second this one.
LABEL="openupstream=dev"
CLUSTER_LABEL="cluster=$PREFIX"
SELECTOR="$LABEL,$CLUSTER_LABEL"
SERVER_TYPE=${SERVER_TYPE:-cpx32}
IMAGE=${IMAGE:-ubuntu-24.04}
K3S_VERSION=${K3S_VERSION:-v1.36.5+k3s1}
VOLUME_GB=${VOLUME_GB:-40}
HOURS=${HOURS:-2}
read -r -a SITES <<<"${SITES:-hetzner-fsn1 ovh-lim netcup-nbg}"
read -r -a LOCATIONS <<<"${LOCATIONS:-fsn1 hel1 nbg1}"
[[ ${#SITES[@]} -eq 3 && ${#LOCATIONS[@]} -eq 3 ]] ||
  { echo "SITES and LOCATIONS each need three entries: two compute Sites, then the third" >&2; exit 1; }
location() { # site → its Hetzner Cloud location
  local i
  for i in 0 1 2; do [[ ${SITES[$i]} == "$1" ]] && echo "${LOCATIONS[$i]}"; done
  return 0
}

mkdir -p "$STATE"
chmod 700 "$STATE"
# down.sh reads them, so it deletes this cluster and no other.
if [[ -f $STATE/prefix && $(cat "$STATE/prefix") != "$PREFIX" ]]; then
  echo "this checkout's .state belongs to the cluster $(cat "$STATE/prefix"), not $PREFIX: delete that one first (./down.sh)" >&2
  exit 1
fi
echo "$PREFIX" >"$STATE/prefix"
echo "$NAME" >"$STATE/name"
# After the name is written: when the budget refuses, a down.sh here still
# means this cluster, not the default one. Two volumes, one per compute node.
./budget.sh reserve "$PREFIX" "$HOURS" "$SERVER_TYPE" "$((2 * VOLUME_GB))" "${LOCATIONS[@]}"
# Only a note: without the job a forgotten cluster bills on (decision 263).
[[ $(uname) != Darwin ]] || ./reaper.sh check >/dev/null || true
SSH=(ssh -i "$STATE/id_ed25519" -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$STATE/known_hosts" -o ConnectTimeout=10)

[[ -f $STATE/id_ed25519 ]] || ssh-keygen -q -t ed25519 -N '' -C "$PREFIX" -f "$STATE/id_ed25519"
[[ -f $STATE/token ]] || openssl rand -hex 32 >"$STATE/token"

hcloud ssh-key describe "$PREFIX" >/dev/null 2>&1 ||
  hcloud ssh-key create --name "$PREFIX" --public-key-from-file "$STATE/id_ed25519.pub" --label "$LABEL" --label "$CLUSTER_LABEL" >/dev/null

for site in "${SITES[@]}"; do
  name="$PREFIX-$site"
  hcloud server describe "$name" >/dev/null 2>&1 && continue
  echo "creating $name in $(location "$site")"
  hcloud server create --name "$name" --type "$SERVER_TYPE" --image "$IMAGE" \
    --location "$(location "$site")" --ssh-key "$PREFIX" \
    --label "$LABEL" --label "$CLUSTER_LABEL" --label "site=$site" >/dev/null
done

ip() { hcloud server ip "$PREFIX-$1"; }
IPS=()
for site in "${SITES[@]}"; do IPS+=("$(ip "$site")"); done
ADMIN_IP=$(curl -fsS -4 https://ifconfig.me)

# The node-to-node ports only from the other nodes; SSH and the Kubernetes
# API only from here (Tailscale replaces this on the real cluster); HTTP and
# HTTPS from everywhere, for Traefik (ingress.sh).
nodes_json=$(printf '"%s/32",' "${IPS[@]}" | sed 's/,$//')
cat >"$STATE/firewall.json" <<EOF
[
  {"direction": "in", "protocol": "icmp", "source_ips": ["0.0.0.0/0", "::/0"]},
  {"direction": "in", "protocol": "tcp", "port": "22", "source_ips": ["$ADMIN_IP/32"]},
  {"direction": "in", "protocol": "tcp", "port": "6443", "source_ips": ["$ADMIN_IP/32"]},
  {"direction": "in", "protocol": "tcp", "port": "80", "source_ips": ["0.0.0.0/0", "::/0"]},
  {"direction": "in", "protocol": "tcp", "port": "443", "source_ips": ["0.0.0.0/0", "::/0"]},
  {"direction": "in", "protocol": "tcp", "port": "any", "source_ips": [$nodes_json]},
  {"direction": "in", "protocol": "udp", "port": "any", "source_ips": [$nodes_json]}
]
EOF
hcloud firewall describe "$PREFIX" >/dev/null 2>&1 ||
  hcloud firewall create --name "$PREFIX" --label "$LABEL" --label "$CLUSTER_LABEL" >/dev/null
hcloud firewall replace-rules "$PREFIX" --rules-file "$STATE/firewall.json" >/dev/null
# Applied by this cluster's labels, so it also covers servers created on a
# re-run, and no other cluster's.
hcloud firewall describe "$PREFIX" -o json |
  jq -e --arg label "$SELECTOR" '.applied_to[]? | select(.label_selector.selector == $label)' >/dev/null ||
  hcloud firewall apply-to-resource "$PREFIX" --type label_selector --label-selector "$SELECTOR" >/dev/null

for node_ip in "${IPS[@]}"; do
  until "${SSH[@]}" "root@$node_ip" true 2>/dev/null; do sleep 3; done
done

# The volume group on the compute nodes, from a volume of their own; down.sh
# deletes the volumes by label, as it does the servers.
for i in 0 1; do
  site=${SITES[$i]}
  name="$PREFIX-$site"
  hcloud volume describe "$name" >/dev/null 2>&1 ||
    hcloud volume create --name "$name" --size "$VOLUME_GB" --server "$name" --label "$LABEL" --label "$CLUSTER_LABEL" >/dev/null
  device=$(hcloud volume describe "$name" -o json | jq -r .linux_device)
  until "${SSH[@]}" "root@${IPS[$i]}" test -b "$device"; do sleep 2; done
  echo "volume group on $site ($device)"
  "${SSH[@]}" "root@${IPS[$i]}" bash -s -- "$device" <../topolvm/vgcreate.sh
done

# The node's public address is its ExternalIP, which dns.sh puts into DNS.
source ../dev-cluster/k3s-server-args.sh
install_k3s() { # site, ip, extra args...
  local site=$1 node_ip=$2
  shift 2
  echo "installing k3s on $site ($node_ip)"
  "${SSH[@]}" "root@$node_ip" "curl -sfL https://get.k3s.io | INSTALL_K3S_VERSION='$K3S_VERSION' K3S_TOKEN='$(cat "$STATE/token")' sh -s - server \
    $(k3s_server_args "$site" "$node_ip") \
    --node-external-ip $node_ip \
    $*"
}

# Our AppArmor profile for containers on every node with AppArmor, before
# containerd loads its own: without it Ubuntu 26.04 (IMAGE=ubuntu-26.04)
# keeps a container's processes from signalling each other and Postgres
# never starts (ARCHITECTURE.md, decision 113).
for node_ip in "${IPS[@]}"; do
  if "${SSH[@]}" "root@$node_ip" test -d /sys/kernel/security/apparmor; then
    echo "installing the AppArmor profile cri-containerd.apparmor.d on $node_ip"
    "${SSH[@]}" "root@$node_ip" "tee /etc/apparmor.d/cri-containerd.apparmor.d >/dev/null && apparmor_parser -r /etc/apparmor.d/cri-containerd.apparmor.d" \
      <../apparmor/cri-containerd.apparmor.d
  fi
done

# The kernel settings every node gets (decision 205): inotify limits high
# enough to follow every pod's logs.
for node_ip in "${IPS[@]}"; do
  echo "kernel settings on $node_ip"
  "${SSH[@]}" "root@$node_ip" bash -s <../node/sysctl.sh
done

# gVisor on the compute nodes, before k3s renders containerd's config at its
# first start; the label lets the RuntimeClass gvisor schedule only there.
for node_ip in "${IPS[0]}" "${IPS[1]}"; do
  echo "installing gVisor on $node_ip"
  "${SSH[@]}" "root@$node_ip" bash -s <../gvisor/install.sh
done

# Encrypted swap, which the kubelet tolerates, on the compute nodes, before
# k3s starts (decision 193): a VM has one disk, so a swap file of a quarter
# of its memory stands in for the servers' swap partitions.
for node_ip in "${IPS[0]}" "${IPS[1]}"; do
  echo "setting up swap on $node_ip"
  "${SSH[@]}" "root@$node_ip" bash -s -- --file <../swap/setup.sh
done

FIRST=${IPS[0]}
COMPUTE="--node-label openupstream.io/compute-site=true --node-label openupstream.io/gvisor=true"
install_k3s "${SITES[0]}" "$FIRST" --cluster-init $COMPUTE --node-label openupstream.io/default-site=true
install_k3s "${SITES[1]}" "${IPS[1]}" --server "https://$FIRST:6443" $COMPUTE
install_k3s "${SITES[2]}" "${IPS[2]}" --server "https://$FIRST:6443" \
  --node-taint openupstream.io/quorum-only=true:NoSchedule

"${SSH[@]}" "root@$FIRST" cat /etc/rancher/k3s/k3s.yaml |
  sed "s/127.0.0.1/$FIRST/; s/: default$/: $PREFIX/" >"$STATE/kubeconfig"
chmod 600 "$STATE/kubeconfig"

KUBECONFIG=$STATE/kubeconfig kubectl wait --for=condition=Ready node --all --timeout=5m
KUBECONFIG=$STATE/kubeconfig kubectl apply -f ../gvisor/runtimeclass.yaml >/dev/null
echo "export KUBECONFIG=$PWD/$STATE/kubeconfig"
# With the smaller Functions runner (decision 237): two replicas of
# production's 2 GiB do not fit the compute nodes of three cpx32.
if [[ -n $NAME ]]; then
  echo "then: FUNCTION_RUNNER_MEMORY_MB=1536 PLATFORM_DOMAIN=$NAME.dev.openupstream.com CUSTOMER_DOMAIN=$NAME.dev.openupstream.app ../dev-cluster/install-multi-node.sh"
else
  echo "then: FUNCTION_RUNNER_MEMORY_MB=1536 ../dev-cluster/install-multi-node.sh"
fi
echo "The API server is on $FIRST (${SITES[0]}); switch the kubeconfig to"
echo "another node's IP before switching that Site off."
