#!/usr/bin/env bash
# Turns three fresh Linux servers into the k3s cluster the platform is
# installed on, one node per Site (ARCHITECTURE.md, decision 117). Used for
# production and by ../dev-cluster-hetzner/up.sh, so every dev session tests
# it. Runs on your machine, over SSH; README.md says what to order and how
# to partition it.
#
#   SETTINGS=~/.config/openupstream/production.env ./setup-nodes.sh
#
# On every node: the host firewall (firewall.sh), SSH with keys only
# (sshd.sh), our AppArmor profile, the kernel settings (sysctl.sh) and k3s
# with embedded etcd. On the two compute nodes also the volume group for the
# Databases, gVisor and encrypted swap. Then the RuntimeClass gvisor and the
# kubeconfig. It checks all three servers before it changes any.
#
# Safe to run again: it applies the settings again and leaves a node that
# has k3s alone (a k3s upgrade is docs/runbooks/node-maintenance.md). A
# server that lost k3s, or a new one in its place, joins the cluster the
# other nodes run; it never starts a second cluster beside them. Remove the
# old node first (kubectl delete node).
#
# Settings, from the environment or the file SETTINGS names
# (servers.env.example):
#
#   NODES           three SSH targets (user@host or an alias), space-
#                   separated: the two compute nodes, the first of them the
#                   default Site, then the third. root, or a user with
#                   passwordless sudo; the login must work with a key.
#   VOLUME_DEVICES  the empty block device of each compute node for the
#                   Databases, e.g. "/dev/vda4 /dev/sda4".
#   SITES           their Site ids, "site-1 site-2 site-3" unless set.
#                   Permanent once the platform is installed (ADR-0007).
#   SWAP            each compute node's swap: "file" (a quarter of its
#                   memory, the default) or its empty partitions, comma-
#                   separated, e.g. "/dev/nvme0n1p3,/dev/nvme1n1p3 file".
#   API_FROM        IPv4 addresses or CIDRs that may reach the Kubernetes
#                   API. Empty (the default): nobody from outside, and the
#                   kubeconfig goes through an SSH tunnel.
#   CLUSTER_NAME    the kubeconfig's context, "production" unless set.
#   STATE           where the kubeconfig goes,
#                   ~/.config/openupstream/<CLUSTER_NAME> unless set.
#   DEPLOY_BRANCH   the only branch the platform may be installed from
#                   (decision 176), main unless set; empty for any commit.
#   K3S_VERSION, TUNNEL_PORT, SSH_CONFIG (a file for ssh -F).
#
# Needs: ssh here; on the servers x86_64 with Ubuntu or Debian, a public
# IPv4 address each and names (hostnames) of their own.
set -euo pipefail

if [[ -n ${SETTINGS:-} ]]; then
  [[ -f $SETTINGS ]] || { echo "no settings file $SETTINGS" >&2; exit 1; }
  # shellcheck disable=SC1090
  source "$SETTINGS"
fi
read -r -a NODE_LIST <<<"${NODES:-}"
read -r -a SITE_LIST <<<"${SITES:-site-1 site-2 site-3}"
read -r -a VOLUME_LIST <<<"${VOLUME_DEVICES:-}"
read -r -a SWAP_LIST <<<"${SWAP:-file file}"
API_FROM=${API_FROM:-}
CLUSTER_NAME=${CLUSTER_NAME:-production}
STATE=${STATE:-${XDG_CONFIG_HOME:-$HOME/.config}/openupstream/$CLUSTER_NAME}
DEPLOY_BRANCH=${DEPLOY_BRANCH-main}
K3S_VERSION=${K3S_VERSION:-v1.36.5+k3s1}
TUNNEL_PORT=${TUNNEL_PORT:-16443}

fail() { echo "$*" >&2; exit 1; }
[[ ${#NODE_LIST[@]} -eq 3 ]] || fail "NODES needs three SSH targets: the two compute nodes, then the third"
[[ ${#SITE_LIST[@]} -eq 3 ]] || fail "SITES needs three ids: the two compute Sites, then the third"
[[ ${#VOLUME_LIST[@]} -eq 2 ]] || fail "VOLUME_DEVICES needs one block device per compute node, e.g. \"/dev/vda4 /dev/sda4\""
[[ ${#SWAP_LIST[@]} -eq 2 ]] || fail "SWAP needs one value per compute node: file, or its partitions"

mkdir -p "$STATE"
chmod 700 "$STATE"
STATE=$(cd "$STATE" && pwd)
[[ -z ${SSH_CONFIG:-} || $SSH_CONFIG == /* ]] || SSH_CONFIG=$PWD/$SSH_CONFIG
cd "$(dirname "$0")"
source ../dev-cluster/lib.sh
source ../dev-cluster/k3s-server-args.sh
for site in "${SITE_LIST[@]}"; do
  valid_site_id "$site" || fail "not a Site id (letters, digits, '-', '_' and '.', at most 63): $site"
done
[[ $(printf '%s\n' "${SITE_LIST[@]}" | sort -u | wc -l) -eq 3 ]] || fail "SITES must be three different ids"

# BatchMode: a login that needs a password fails here, before sshd.sh
# switches passwords off.
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10)
[[ -z ${SSH_CONFIG:-} ]] || SSH+=(-F "$SSH_CONFIG")
# Runs the script on stdin as root on a node, with the arguments given.
on() { # node's index, arguments… < script
  local target=${NODE_LIST[$1]} sudo="sudo -n " arguments=
  shift
  [[ $target != root@* ]] || sudo=
  [[ $# -eq 0 ]] || arguments=$(printf ' %q' "$@")
  "${SSH[@]}" "$target" "${sudo}env DEBIAN_FRONTEND=noninteractive bash -s --$arguments"
}

# 1. The three servers, read only. One line each: arch, distribution,
# hostname, IPv4 address, whether k3s is installed and runs, another
# firewall in the way, swap that is not encrypted (Ubuntu's installer makes
# /swap.img; ours is a dm-crypt device).
echo "checking the servers"
ADDRESSES=() NAMES=() K3S=()
for i in 0 1 2; do
  facts=$(on "$i" <<'REMOTE'
# A cloud image still sets itself up after the first login works.
! command -v cloud-init >/dev/null || cloud-init status --wait >/dev/null 2>&1 || true
address=$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')
k3s=no
[ ! -x /usr/local/bin/k3s ] || k3s=stopped
! systemctl is-active --quiet k3s || k3s=running
other=none
! { command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; } || other=ufw
! systemctl is-active --quiet firewalld || other=firewalld
swap=$(awk 'NR > 1 && $1 !~ "^/dev/(dm-|mapper/)" {print $1; exit}' /proc/swaps)
echo "$(uname -m) $(. /etc/os-release && echo "$ID") $(hostname) ${address:-none} $k3s $other ${swap:-none}"
REMOTE
  ) || fail "cannot run commands as root on ${NODE_LIST[$i]}: log in once with your key (ssh ${NODE_LIST[$i]}); a user other than root needs passwordless sudo"
  read -r arch distribution name address k3s other swap <<<"$facts"
  [[ $arch == x86_64 ]] || fail "${NODE_LIST[$i]} is $arch; the platform's images and gVisor need x86_64"
  [[ $distribution == ubuntu || $distribution == debian ]] || fail "${NODE_LIST[$i]} runs $distribution; use Ubuntu or Debian"
  # A Kubernetes node name.
  [[ $name =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] ||
    fail "${NODE_LIST[$i]}'s hostname $name must be lowercase letters, digits, '-' and '.': hostnamectl set-hostname <name>"
  case $address in
    none | 10.* | 192.168.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].* | 100.6[4-9].* | 100.[7-9][0-9].* | 100.1[01][0-9].* | 100.12[0-7].*)
      fail "${NODE_LIST[$i]} has no public IPv4 address of its own ($address): the nodes reach each other, and DNS points, at it" ;;
  esac
  [[ $other == none ]] || fail "$other is active on ${NODE_LIST[$i]} and would block the cluster: switch it off (for ufw: ufw disable), this script sets up a firewall of its own"
  [[ $swap == none ]] || fail "${NODE_LIST[$i]} swaps to $swap, which is not encrypted, and customers' memory would end up there: swapoff $swap, take its line out of /etc/fstab and delete the file"
  echo "  ${SITE_LIST[$i]}: $name, $address, k3s: $k3s"
  ADDRESSES+=("$address") NAMES+=("$name") K3S+=("$k3s")
done
[[ $(printf '%s\n' "${NAMES[@]}" | sort -u | wc -l) -eq 3 ]] || fail "the servers need three different hostnames: hostnamectl set-hostname <name>"
[[ $(printf '%s\n' "${ADDRESSES[@]}" | sort -u | wc -l) -eq 3 ]] || fail "NODES names the same server twice"
# The node whose cluster the others join. None of them running k3s, but one
# that has it installed: a cluster that is down, not a new one.
SEED=
for i in 0 1 2; do
  [[ -n $SEED || ${K3S[$i]} != running ]] || SEED=$i
done
if [[ -z $SEED && " ${K3S[*]} " == *" stopped "* ]]; then
  fail "k3s is installed but runs on no server: start it there first (systemctl start k3s), or a second cluster would be made. Only if its installation never finished and there is no cluster yet: remove it there (k3s-uninstall.sh, or rm /usr/local/bin/k3s when that is missing) and run this again"
fi

# 2. The volume group first: it refuses a device that is not empty, before
# anything else is changed.
for i in 0 1; do
  echo "volume group on ${SITE_LIST[$i]} (${VOLUME_LIST[$i]})"
  on "$i" "${VOLUME_LIST[$i]}" <../topolvm/vgcreate.sh
done

# 3. Every node: SSH and the firewall. The confirmation takes a connection
# of its own; without it the rules undo themselves.
for i in 0 1 2; do
  echo "SSH and firewall on ${SITE_LIST[$i]}"
  on "$i" <sshd.sh
  on "$i" apply "${ADDRESSES[*]}" "$API_FROM" <firewall.sh
  on "$i" confirm <firewall.sh ||
    fail "no SSH connection to ${NODE_LIST[$i]} through the new firewall; it is taken out again within two minutes"
done

# How far apart the Sites are: a commit waits for etcd's majority, a
# Database's standby follows over the same line.
between() { # from, to
  local ms
  ms=$(on "$1" "${ADDRESSES[$2]}" <<<'ping -c 5 -i 0.2 -q "$1" | sed -n "s|.*= [0-9.]*/\([0-9.]*\)/.*|\1|p"') || ms=
  echo "  ${SITE_LIST[$1]} to ${SITE_LIST[$2]}: ${ms:-not measured}${ms:+ ms}"
  if [[ $1 == 0 && $2 == 1 && -n $ms ]] && awk -v ms="$ms" 'BEGIN { exit !(ms > 10) }'; then
    echo "  warning: more than 10 ms between the compute Sites; ADR-0002 rejected 25 ms as too far" >&2
  fi
}
echo "round-trip times"
between 0 1
between 0 2
between 1 2

# 4. Every node: the AppArmor profile for containers (decision 113) and the
# kernel settings (decision 205), before k3s.
for i in 0 1 2; do
  echo "AppArmor profile and kernel settings on ${SITE_LIST[$i]}"
  {
    cat <<'REMOTE'
set -euo pipefail
[ -d /sys/kernel/security/apparmor ] || exit 0
command -v apparmor_parser >/dev/null || { apt-get update -qq && apt-get install -y -qq apparmor >/dev/null; }
cat >/etc/apparmor.d/cri-containerd.apparmor.d <<'PROFILE'
REMOTE
    cat ../apparmor/cri-containerd.apparmor.d
    printf 'PROFILE\napparmor_parser -r /etc/apparmor.d/cri-containerd.apparmor.d\n'
  } | on "$i"
  on "$i" <sysctl.sh
done

# 5. The compute nodes: gVisor (decision 90), before k3s renders
# containerd's config at its first start, and swap (decision 193).
for i in 0 1; do
  # The template is what install.sh writes last.
  if on "$i" <<<'[ ! -f /var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.tmpl ]'; then
    echo "installing gVisor on ${SITE_LIST[$i]}"
    on "$i" <../gvisor/install.sh
  fi
  echo "swap on ${SITE_LIST[$i]}"
  if [[ ${SWAP_LIST[$i]} == file ]]; then
    on "$i" --file <../swap/setup.sh
  else
    IFS=, read -r -a partitions <<<"${SWAP_LIST[$i]}"
    on "$i" "${partitions[@]}" <../swap/setup.sh
  fi
done

# 6. k3s. The first node starts the cluster and makes its token; the others
# get it from there, so it is kept nowhere else. The node's public address
# is its ExternalIP, which dns.sh puts into DNS. This is the only place
# that labels the nodes (ADR-0007).
COMPUTE="--node-label $COMPUTE_LABEL=true --node-label openupstream.io/gvisor=true"
ROLE=("$COMPUTE --node-label $DEFAULT_LABEL=true" "$COMPUTE" "--node-taint $QUORUM_ONLY_TAINT=true:NoSchedule")
install_k3s() { # node's index, token or empty, extra arguments
  # On stdin, not as arguments, which every user of the server could read.
  on "$1" <<REMOTE
set -euo pipefail
installer=\$(mktemp)
trap 'rm -f "\$installer"' EXIT
curl -sfL -o "\$installer" https://get.k3s.io
export INSTALL_K3S_VERSION='$K3S_VERSION' ${2:+K3S_TOKEN='$2'}
sh "\$installer" server $(k3s_server_args "${SITE_LIST[$1]}" "${ADDRESSES[$1]}") \
  --node-external-ip ${ADDRESSES[$1]} ${ROLE[$1]} $3 </dev/null
REMOTE
}
if [[ -z $SEED ]]; then
  echo "installing k3s on ${SITE_LIST[0]} (${NAMES[0]}), a new cluster"
  install_k3s 0 "" --cluster-init
  SEED=0 K3S[0]=running
fi
for i in 0 1 2; do
  if [[ ${K3S[$i]} == no ]]; then
    echo "installing k3s on ${SITE_LIST[$i]} (${NAMES[$i]}), joining ${NAMES[$SEED]}"
    token=$(on "$SEED" <<<'cat /var/lib/rancher/k3s/server/token')
    install_k3s "$i" "$token" "--server https://${ADDRESSES[$SEED]}:6443"
  elif [[ ${K3S[$i]} == stopped ]]; then
    fail "k3s is installed on ${SITE_LIST[$i]} but does not run: look there (journalctl -u k3s), then run this again"
  else
    echo "k3s runs on ${SITE_LIST[$i]} (${NAMES[$i]})"
  fi
done

on "$SEED" "${NAMES[@]}" <<'REMOTE'
set -euo pipefail
for name in "$@"; do
  tries=0
  until k3s kubectl get node "$name" -o name >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || { echo "the node $name did not register" >&2; exit 1; }
    sleep 2
  done
done
k3s kubectl wait --for=condition=Ready node "$@" --timeout=5m
REMOTE
{
  printf 'k3s kubectl apply -f - >/dev/null <<"MANIFEST"\n'
  cat ../gvisor/runtimeclass.yaml
  printf '\nMANIFEST\n'
} | on "$SEED"
# Written once; a mark changed or removed since is kept (decision 176).
if [[ -n $DEPLOY_BRANCH ]]; then
  on "$SEED" "$LAYOUT_NAMESPACE" "$DEPLOY_SOURCE_CONFIGMAP" "$DEPLOY_BRANCH" <<'REMOTE'
set -euo pipefail
! k3s kubectl get namespace "$1" >/dev/null 2>&1 || exit 0
k3s kubectl create namespace "$1" >/dev/null
k3s kubectl -n "$1" create configmap "$2" --from-literal=branch="$3" >/dev/null
REMOTE
fi

# 7. The kubeconfig: straight to the first node, or through a tunnel.
server=${ADDRESSES[$SEED]}:6443
[[ -n $API_FROM ]] || server=127.0.0.1:$TUNNEL_PORT
kubeconfig=$(on "$SEED" <<<'cat /etc/rancher/k3s/k3s.yaml')
(umask 077 && sed "s/127.0.0.1:6443/$server/; s/: default$/: $CLUSTER_NAME/" <<<"$kubeconfig" >"$STATE/kubeconfig")
chmod 600 "$STATE/kubeconfig"
if [[ -z $API_FROM ]]; then
  echo "The Kubernetes API is closed from outside. Keep a tunnel open while you use it:"
  echo "  ssh -N -L $TUNNEL_PORT:127.0.0.1:6443 ${NODE_LIST[$SEED]}"
  echo "(through another node when that one is down), then:"
fi
echo "export KUBECONFIG=$STATE/kubeconfig"
