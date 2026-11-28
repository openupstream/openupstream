#!/usr/bin/env bash
# Installs Kata Containers with Cloud Hypervisor on a compute node and adds it
# to k3s's containerd as the runtime handler `kata-clh`, which the
# RuntimeClass `kata` (runtimeclass.yaml) names. A pod of that class runs in
# its own virtual machine with its own kernel, so the node needs /dev/kvm:
# bare metal, or a VM with nested virtualization.
#
# Run as root on the node, after ../gvisor/install.sh: that script writes
# containerd's config template anew, this one appends its handler to it, so
# run this again whenever that one ran. On a node where k3s already runs
# this restarts it. The release is pinned and its archive checked against
# the hash recorded here, as for gVisor (ARCHITECTURE.md, decision 90).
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
# start at /opt/kata, where the configuration expects them.
rm -rf /opt/kata
tar --zstd -xf "$archive" -C / \
  --exclude='*openvmm*' --exclude='*qemu*' --exclude='*nvidia*' \
  --exclude='*debug*' --exclude='*dragonball*' --exclude='*confidential*' \
  --exclude='*coco*' --exclude='*devkit*' --exclude='*mariner*' \
  --exclude='*td-shim*' --exclude='*nydus*'

# The guest reaches the shim over vsock and its network through vhost-net.
printf 'vhost_vsock\nvhost_net\n' >/etc/modules-load.d/kata-containers.conf
modprobe vhost_vsock
modprobe vhost_net

template=/var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.tmpl
mkdir -p "$(dirname "$template")"
[[ -f $template ]] || echo '{{ template "base" . }}' >"$template"
if ! grep -q "runtimes.kata-clh\]" "$template"; then
  cat >>"$template" <<'TOML'

[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.kata-clh]
  runtime_type = "io.containerd.kata-clh.v2"
  runtime_path = "/opt/kata/runtime-rs/bin/containerd-shim-kata-v2"
  privileged_without_host_devices = true
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.kata-clh.options]
  ConfigPath = "/opt/kata/share/defaults/kata-containers/runtime-rs/configuration-clh-runtime-rs.toml"
TOML
fi
/opt/kata/bin/cloud-hypervisor --version
# A k3s that already runs renders the template only when it starts again.
if systemctl is-active --quiet k3s; then
  systemctl restart k3s
fi
