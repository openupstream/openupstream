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
#
# What keeps a node from running out of memory and swap together (decision
# 204, after the Incus dev cluster froze in a test on 2026-11-30):
# - The kubelet evicts at `memory.available<100Mi`, the Kubernetes default.
#   k3s sets `evictionHard` for its disks only, and a kubelet given any
#   threshold drops all its defaults, so it never evicted for memory and
#   never reported MemoryPressure. k3s's disk thresholds are restated.
# - kswapd starts earlier (`vm.min_free_kbytes` 1% of memory, at least
#   128 MiB; `vm.watermark_scale_factor` 200, 2% between its watermarks),
#   as Kubernetes' swap tuning guide advises, so the kernel swaps before
#   processes stall in reclaim; the eviction threshold stays below
#   min_free_kbytes, so pods get to swap before they are evicted.
# - k3s (the kubelet, containerd, the node's etcd member) never swaps
#   (`MemorySwapMax=0` on its unit), so it keeps answering when the node is
#   short of memory.
# - The swap agent stops the pod holding the most swap once memory and swap
#   are nearly gone together (operators/src/swap-agent/guard.ts).
set -euo pipefail

SWAP_PRIORITY=10
FILE=/var/lib/openupstream-swap
KUBELET_DROPIN=/var/lib/rancher/k3s/agent/etc/kubelet.conf.d/50-swap.conf
SYSCTL_FILE=/etc/sysctl.d/90-openupstream-memory.conf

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

kib=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
min_free=$((kib / 100 > 131072 ? kib / 100 : 131072))
printf 'vm.min_free_kbytes = %s\nvm.watermark_scale_factor = 200\n' "$min_free" >"$SYSCTL_FILE"
sysctl -q -p "$SYSCTL_FILE"

# A drop-in for either unit the k3s installer may create (server, agent),
# written before it exists; on a running k3s also applied at once.
for unit in k3s k3s-agent; do
  mkdir -p "/etc/systemd/system/$unit.service.d"
  printf '[Service]\nMemorySwapMax=0\n' >"/etc/systemd/system/$unit.service.d/50-no-swap.conf"
done
systemctl daemon-reload
for unit in k3s k3s-agent; do
  if systemctl is-active --quiet "$unit"; then
    systemctl set-property --runtime "$unit.service" MemorySwapMax=0
  fi
done
# set-property leaves its runtime drop-in unloaded (NeedDaemonReload=yes,
# and a warning on every systemctl call for the unit).
systemctl daemon-reload

mkdir -p "$(dirname "$KUBELET_DROPIN")"
dropin='apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
failSwapOn: false
memorySwap:
  swapBehavior: NoSwap
evictionHard:
  memory.available: 100Mi
  imagefs.available: 5%
  nodefs.available: 5%'
if [[ ! -f $KUBELET_DROPIN || $(cat "$KUBELET_DROPIN") != "$dropin" ]]; then
  printf '%s\n' "$dropin" >"$KUBELET_DROPIN"
  if systemctl is-active --quiet k3s; then
    echo "restarting k3s for the kubelet's swap settings"
    systemctl restart k3s
  fi
fi
