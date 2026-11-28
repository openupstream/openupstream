#!/usr/bin/env bash
# Installs Kata Containers with Cloud Hypervisor on a compute node and adds it
# to k3s's containerd as the runtime handler `kata-clh`, which the
# RuntimeClass `kata` (runtimeclass.yaml) names. A pod of that class runs in
# its own virtual machine with its own kernel, so the node needs /dev/kvm:
# bare metal, or a VM with nested virtualization.
#
# Run as root on the node. The handler is a file of its own in the directory
# k3s's containerd configuration imports, so it does not depend on
# ../gvisor/install.sh, which writes the configuration's template. On a node
# where k3s already runs this restarts it. The release is pinned and its
# archive checked against the hash recorded here, as for gVisor
# (ARCHITECTURE.md, decision 90).
#
# KATA_ARCHIVE names an archive that is already on the node (the download is
# 1 GB); it is checked against the same hash.
set -euo pipefail

KATA_RELEASE=4.4.0
KATA_SHA256=ccbc0cbc591089d0c57012b78da64b23ef43e0bac0f869dc7bfebe8588c33986
[[ $(uname -m) == x86_64 ]] || { echo "only x86_64 is pinned" >&2; exit 1; }
[[ -c /dev/kvm ]] || { echo "no /dev/kvm: Kata needs bare metal or nested virtualization" >&2; exit 1; }

command -v zstd >/dev/null || { apt-get update -qq && apt-get install -y -qq zstd >/dev/null; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
archive=${KATA_ARCHIVE:-$work/kata.tar.zst}
[[ -n ${KATA_ARCHIVE:-} ]] || curl -fsSL -o "$archive" \
  "https://github.com/kata-containers/kata-containers/releases/download/$KATA_RELEASE/kata-static-$KATA_RELEASE-amd64.tar.zst"
echo "$KATA_SHA256  $archive" | sha256sum -c --quiet

# The archive holds every hypervisor and guest image Kata supports (2.2 GB);
# Cloud Hypervisor with the plain guest needs about 250 MB of it. Its paths
# start at ./opt/kata, where the configuration expects them. Kata's default
# configuration is QEMU's, so its links point at nothing here and go. The
# new copy is put in place in one step: pods that run keep the files they
# have open, and one that starts meanwhile finds either copy.
rm -rf /opt/kata.new /opt/kata.old
mkdir /opt/kata.new
tar --zstd -xf "$archive" -C /opt/kata.new --strip-components=3 \
  --exclude='*openvmm*' --exclude='*qemu*' --exclude='*nvidia*' \
  --exclude='*debug*' --exclude='*dragonball*' --exclude='*confidential*' \
  --exclude='*coco*' --exclude='*devkit*' --exclude='*mariner*' \
  --exclude='*td-shim*' --exclude='*nydus*'
find /opt/kata.new -xtype l -delete
[[ ! -e /opt/kata ]] || mv /opt/kata /opt/kata.old
mv /opt/kata.new /opt/kata
rm -rf /opt/kata.old

# The guest reaches the shim over vsock and its network through vhost-net.
# Where both devices are there already (a container that was given its
# host's), there is nothing to load and often no modprobe that could.
printf 'vhost_vsock\nvhost_net\n' >/etc/modules-load.d/kata-containers.conf
[[ -c /dev/vhost-vsock ]] || modprobe vhost_vsock
[[ -c /dev/vhost-net ]] || modprobe vhost_net

# k3s's containerd configuration imports every file in this directory.
dropins=/var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.d
mkdir -p "$dropins"
cat >"$dropins/kata.toml" <<'TOML'
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.kata-clh]
  runtime_type = "io.containerd.kata-clh.v2"
  runtime_path = "/opt/kata/runtime-rs/bin/containerd-shim-kata-v2"
  privileged_without_host_devices = true
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.kata-clh.options]
  ConfigPath = "/opt/kata/share/defaults/kata-containers/runtime-rs/configuration-clh-runtime-rs.toml"
TOML
/opt/kata/bin/cloud-hypervisor --version
# A k3s that already runs reads the file only when it starts again; a node
# that joined as an agent runs the unit k3s-agent.
for unit in k3s k3s-agent; do
  if systemctl is-active --quiet "$unit"; then
    systemctl restart "$unit"
  fi
done
