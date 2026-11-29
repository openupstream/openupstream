#!/usr/bin/env bash
# Encrypted swap on a compute node and the kubelet's LimitedSwap
# (ARCHITECTURE.md, decision 193). Runs on the node as root, before k3s is
# installed or with k3s running (then it restarts k3s once). Idempotent.
#
#   setup.sh /dev/nvme0n1p3 /dev/nvme1n1p3   a server: one swap partition per
#                                            NVMe disk, outside the RAID,
#                                            8 GB each on a 64 GB server
#   setup.sh --file                          a dev cluster's VM: a swap file
#                                            of a quarter of its memory
#
# Each swap device is encrypted with dm-crypt under a new random key at
# every boot (/etc/crypttab, `swap`), so what was swapped out is unreadable
# once the node is off: swap holds customers' memory and Secrets. The
# partitions get the same priority, so the kernel spreads pages over both
# disks; a dead disk takes the pages on it with it, and the processes they
# belong to crash (chosen over mirroring them, decision 193).
#
# The kubelet keeps swap from Guaranteed pods and from containers whose
# memory request equals their limit (LimitedSwap), so Databases never swap;
# the others get swap in proportion to their request. Under gVisor that
# limit does not hold, and the swap agent sets the pod's own
# (operators/src/swap-agent).
set -euo pipefail

SWAP_PRIORITY=10
FILE=/var/lib/openupstream-swap
KUBELET_DROPIN=/var/lib/rancher/k3s/agent/etc/kubelet.conf.d/50-swap.conf

[[ $# -ge 1 ]] || { echo "usage: setup.sh <partition>… | --file" >&2; exit 1; }

sources=()
if [[ $1 == --file ]]; then
  if [[ ! -f $FILE ]]; then
    kib=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
    mib=$((kib / 1024 / 4))
    echo "creating a swap file of $mib MiB ($FILE)"
    fallocate -l "${mib}M" "$FILE"
    chmod 600 "$FILE"
  fi
  sources=("$FILE")
else
  for device in "$@"; do
    [[ -b $device ]] || { echo "$device is not a block device" >&2; exit 1; }
    sources+=("$device")
  done
fi

command -v cryptsetup >/dev/null || { apt-get update -qq && apt-get install -y -qq cryptsetup >/dev/null; }

names=()
i=0
for source in "${sources[@]}"; do
  name=oupswap$i
  i=$((i + 1))
  names+=("$name")
  existing=$(awk -v name="$name" '$1 == name {print $2}' /etc/crypttab 2>/dev/null)
  if [[ -n $existing && $existing != "$source" ]]; then
    echo "$name is $existing in /etc/crypttab, not $source; remove its lines from /etc/crypttab and /etc/fstab by hand first" >&2
    exit 1
  fi
  if [[ -z $existing ]]; then
    # A partition must hold nothing: never turn a disk with data into swap.
    if [[ -b $source && -n $(wipefs -n "$source") ]]; then
      echo "$source is not empty; wipe it by hand if it may become swap" >&2
      exit 1
    fi
    echo "$name $source /dev/urandom swap,cipher=aes-xts-plain64,size=512,sector-size=4096" >>/etc/crypttab
    echo "/dev/mapper/$name none swap sw,pri=$SWAP_PRIORITY 0 0" >>/etc/fstab
  fi
done
# The generator makes a unit per crypttab line; each is started by name,
# since an already active cryptsetup.target pulls in nothing new.
systemctl daemon-reload
for name in "${names[@]}"; do
  systemctl start "systemd-cryptsetup@$name.service"
done
swapon -a
swapon --show

mkdir -p "$(dirname "$KUBELET_DROPIN")"
dropin='apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
failSwapOn: false
memorySwap:
  swapBehavior: LimitedSwap'
if [[ ! -f $KUBELET_DROPIN || $(cat "$KUBELET_DROPIN") != "$dropin" ]]; then
  printf '%s\n' "$dropin" >"$KUBELET_DROPIN"
  if systemctl is-active --quiet k3s; then
    echo "restarting k3s for the kubelet's swap settings"
    systemctl restart k3s
  fi
fi
