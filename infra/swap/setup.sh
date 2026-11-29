#!/usr/bin/env bash
# Encrypted swap on a compute node, with the kubelet told to tolerate it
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
# The kubelet runs with swap on the node but gives no container any
# (`swapBehavior: NoSwap`): Databases and the other runc pods never swap.
# Customers' pods run under gVisor, whose memory the kubelet's container
# limits do not reach; the swap agent gives each its swap on the pod's own
# cgroup (operators/src/swap-agent). Not LimitedSwap: the kubelet refuses
# to resize a container it gave swap in place ("In-place resize of
# containers with swap is not supported", Incus dev cluster, 2026-11-29),
# and the memory sizing pass lowers requests in place.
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

changed=0
i=0
for source in "${sources[@]}"; do
  name=oupswap$i
  i=$((i + 1))
  if ! grep -q "^$name " /etc/crypttab 2>/dev/null; then
    # A partition must hold nothing: never turn a disk with data into swap.
    if [[ -b $source && -n $(wipefs -n "$source") ]]; then
      echo "$source is not empty; wipe it by hand if it may become swap" >&2
      exit 1
    fi
    echo "$name $source /dev/urandom swap,cipher=aes-xts-plain64,size=512,sector-size=4096" >>/etc/crypttab
    echo "/dev/mapper/$name none swap sw,pri=$SWAP_PRIORITY 0 0" >>/etc/fstab
    changed=1
  fi
done
if [[ $changed == 1 ]]; then
  systemctl daemon-reload
  systemctl start cryptsetup.target
  swapon -a
fi
swapon --show

mkdir -p "$(dirname "$KUBELET_DROPIN")"
dropin='apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
failSwapOn: false
memorySwap:
  swapBehavior: NoSwap'
if [[ ! -f $KUBELET_DROPIN || $(cat "$KUBELET_DROPIN") != "$dropin" ]]; then
  printf '%s\n' "$dropin" >"$KUBELET_DROPIN"
  if systemctl is-active --quiet k3s; then
    echo "restarting k3s for the kubelet's swap settings"
    systemctl restart k3s
  fi
fi
