#!/usr/bin/env bash
# Kernel settings every node gets, compute or not, quorum node included
# (ARCHITECTURE.md, decision 205). Runs on the node as root, before k3s is
# installed or with k3s running; takes effect at once, no restart.
# Idempotent: run by every node setup on every run.
#
# inotify: each `kubectl logs -f`, and each log the control plane follows
# for `oup logs -f` (control-plane/src/kube.ts), is one inotify instance of
# the kubelet's, counted against root with k3s's own (21 on a server) and a
# few per containerd-shim. Ubuntu allows a user 128 instances: a compute
# node of the Incus dev cluster held about 154, and following a pod's logs
# failed with "failed to create fsnotify watcher: too many open files"
# (2026-12-01). 8192 instances and 524288 watches, the pair k3s's
# maintainers and Red Hat's bug for this error give (decision 205 says
# why). A value the node already has above them is kept: the kernel sizes
# max_user_watches by memory, which on a large server can be more. The
# live value includes this file's, so what a run writes stays: to follow
# the kernel's sizing again (a server given more memory) or a lowered
# minimum, delete the file and reboot before running this again.
#
# systemd-sysctl applies the sysctl.d files in lexical order at boot, so
# another file setting these keys may undo this one: the script names any.
set -euo pipefail

SYSCTL_FILE=${SYSCTL_FILE:-/etc/sysctl.d/90-openupstream-node.conf}
# Where systemd-sysctl reads settings from (a folder of tests' instead);
# /etc/sysctl.conf is read through its link /etc/sysctl.d/99-sysctl.conf.
SYSCTL_DIRS=${SYSCTL_DIRS:-/etc/sysctl.d /run/sysctl.d /usr/lib/sysctl.d}
INOTIFY_INSTANCES=8192
INOTIFY_WATCHES=524288

at_least() { # key, minimum → the larger of the key's live value and minimum
  local current
  current=$(sysctl -n "$1")
  echo $((current > $2 ? current : $2))
}

instances=$(at_least fs.inotify.max_user_instances "$INOTIFY_INSTANCES")
watches=$(at_least fs.inotify.max_user_watches "$INOTIFY_WATCHES")
printf 'fs.inotify.max_user_instances = %s\nfs.inotify.max_user_watches = %s\n' \
  "$instances" "$watches" >"$SYSCTL_FILE"
sysctl -q -p "$SYSCTL_FILE"
sources=()
for dir in $SYSCTL_DIRS; do
  sources+=("$dir"/*.conf)
done
others=$(grep -lsE '^[[:space:]]*fs\.inotify\.max_user_(instances|watches)' "${sources[@]}" |
  grep -vxF "$SYSCTL_FILE" | sort -u || true)
[[ -z $others ]] ||
  echo "warning: these files also set inotify limits and may override $SYSCTL_FILE at boot:" $others >&2
echo "fs.inotify.max_user_instances = $instances, fs.inotify.max_user_watches = $watches"
