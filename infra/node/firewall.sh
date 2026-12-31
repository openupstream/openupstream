#!/usr/bin/env bash
# The host firewall of a node (ARCHITECTURE.md, "Node network and admin
# access"). Runs on the node as root; setup-nodes.sh runs it on every node
# and every run.
#
#   firewall.sh apply "<node address>…" "<address or CIDR>…"
#   firewall.sh confirm
#
# `apply` takes every node's public IPv4 address and, second, who may reach
# the Kubernetes API from outside (may be empty). It loads the rules and
# starts a timer that takes them out again after two minutes, back to the
# rules confirmed before, if any; `confirm`,
# sent over a new SSH connection, stops the timer and keeps the rules
# across reboots. So rules that shut SSH out undo themselves.
#
# From the internet: SSH, 80 and 443, ICMP. From the other nodes:
# everything (WireGuard, etcd, the Kubernetes API, the kubelet, Garage's
# RPC, node-exporter). From this node's pods and, through WireGuard, the
# other nodes': everything; what customers' pods may reach on a node is
# their egress policy's (decision 105).
#
# A table of our own, so nothing here touches the rules of k3s, flannel and
# kube-proxy, and theirs cannot open what this drops: a packet must pass
# every table. Traffic to a pod's hostPort (Traefik's 80 and 443, Mail's
# 25) is rewritten to the pod before the input hook and never comes by
# here; 80 and 443 are open here so that a node without Traefik refuses a
# connection at once instead of letting it time out. Not nftables.service:
# Ubuntu's /etc/nftables.conf starts with `flush ruleset`, which would
# delete k3s's rules too.
set -euo pipefail

DIR=${FIREWALL_DIR:-/etc/openupstream}
UNIT_DIR=${UNIT_DIR:-/etc/systemd/system}
RULES=$DIR/firewall.nft
UNIT=openupstream-firewall
ROLLBACK=openupstream-firewall-rollback

is_ipv4() { [[ $1 =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$ ]]; }
stop_rollback() {
  systemctl stop "$ROLLBACK.timer" 2>/dev/null || true
  systemctl reset-failed "$ROLLBACK.service" 2>/dev/null || true
}
list() { # words → "a, b"
  local joined
  joined=$(printf ', %s' "$@")
  echo "${joined:2}"
}

case ${1:-} in
  apply)
    read -r -a nodes <<<"${2:-}"
    read -r -a api <<<"${3:-}"
    [[ ${#nodes[@]} -gt 0 ]] || { echo "no node addresses given" >&2; exit 1; }
    for address in "${nodes[@]}" ${api[@]+"${api[@]}"}; do
      is_ipv4 "$address" || { echo "not an IPv4 address: $address" >&2; exit 1; }
    done
    command -v nft >/dev/null || { apt-get update -qq && apt-get install -y -qq nftables >/dev/null; }
    # The ports sshd listens on, so a changed one is not shut out.
    read -r -a ssh_ports <<<"$(sshd -T | awk '$1 == "port" {print $2}' | tr '\n' ' ')"
    [[ ${#ssh_ports[@]} -gt 0 ]] || { echo "cannot read sshd's port" >&2; exit 1; }
    api_rule=
    [[ ${#api[@]} -eq 0 ]] || api_rule="ip saddr { $(list "${api[@]}") } tcp dport 6443 accept"

    mkdir -p "$DIR"
    # The first two lines replace the table in one transaction, whether or
    # not it is there.
    cat >"$RULES.new" <<RULES
# Written by infra/node/firewall.sh; run setup-nodes.sh again to change it.
table inet openupstream
delete table inet openupstream
table inet openupstream {
  chain input {
    type filter hook input priority filter; policy drop;
    ct state established,related accept
    ct state invalid drop
    iifname { "lo", "cni0", "flannel-wg" } accept
    meta l4proto { icmp, ipv6-icmp } accept
    udp sport 67 udp dport 68 accept
    ip6 saddr fe80::/10 udp dport 546 accept
    tcp dport { $(list "${ssh_ports[@]}"), 80, 443 } accept
    ip saddr { $(list "${nodes[@]}") } accept
    $api_rule
  }
}
RULES
    nft --check --file "$RULES.new"
    stop_rollback
    undo=(delete table inet openupstream)
    [[ ! -f $RULES ]] || undo=(--file "$RULES")
    systemd-run --quiet --collect --on-active=120 --unit="$ROLLBACK" "$(command -v nft)" "${undo[@]}"
    nft --file "$RULES.new"
    ;;
  confirm)
    [[ -f $RULES.new ]] || { echo "nothing to confirm: run apply first" >&2; exit 1; }
    # Refuses a confirm that came after the timer took the rules out.
    systemctl is-active --quiet "$ROLLBACK.timer" ||
      { echo "the rules were taken out again before they were confirmed; run it again" >&2; exit 1; }
    stop_rollback
    mv "$RULES.new" "$RULES"
    # Before the network is up, so no port is open for a moment at boot.
    cat >"$UNIT_DIR/$UNIT.service" <<UNIT
[Unit]
Description=openupstream host firewall
DefaultDependencies=no
Wants=network-pre.target
Before=network-pre.target shutdown.target
Conflicts=shutdown.target
After=local-fs.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$(command -v nft) --file $RULES

[Install]
WantedBy=multi-user.target
UNIT
    systemctl daemon-reload
    systemctl enable --quiet "$UNIT.service"
    ;;
  *)
    echo 'usage: firewall.sh apply "<node address>…" "<address or CIDR>…" | confirm' >&2
    exit 1
    ;;
esac
