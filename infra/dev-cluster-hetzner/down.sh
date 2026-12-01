#!/usr/bin/env bash
# Deletes everything up.sh created for this checkout's cluster (servers,
# their volumes, firewall, SSH key, local state) and the DNS records that
# ../dev-cluster/ingress.sh and garage.sh created, and the one platform.sh
# created for the waitlist (SIGNUP=closed; read from the cluster, or
# WAITLIST_DOMAIN). Which cluster that is, up.sh wrote into .state/; another
# session's cluster, with another name, is left alone. Without .state/
# (deleting a cluster from another checkout), give NAME or PREFIX as for
# up.sh.
set -euo pipefail

cd "$(dirname "$0")"
NAME=${NAME:-$(cat .state/name 2>/dev/null || true)}
PREFIX=${PREFIX:-$(cat .state/prefix 2>/dev/null || true)}
PREFIX=${PREFIX:-oup-dev${NAME:+-$NAME}}
LABEL="openupstream=dev"
SELECTOR="$LABEL,cluster=$PREFIX"
# A named cluster was installed on domains with its name in front (up.sh
# prints them); without them the default cluster's records would go.
if [[ -n $NAME ]]; then
  export PLATFORM_DOMAIN=${PLATFORM_DOMAIN:-$NAME.dev.openupstream.com}
  export CUSTOMER_DOMAIN=${CUSTOMER_DOMAIN:-$NAME.dev.openupstream.app}
fi
# The DNS records first: they point at the servers' addresses. It never
# fails, so a failure there cannot keep the servers running (and billing).
KUBECONFIG=$PWD/.state/kubeconfig ../dev-cluster/dns-delete-all.sh || true
for name in $(hcloud server list --selector "$SELECTOR" -o noheader -o columns=name); do
  echo "deleting $name"
  hcloud server delete "$name" >/dev/null
done
# Detached with their servers; a volume left behind would bill on.
for name in $(hcloud volume list --selector "$SELECTOR" -o noheader -o columns=name); do
  echo "deleting volume $name"
  hcloud volume delete "$name" >/dev/null
done
hcloud firewall describe "$PREFIX" >/dev/null 2>&1 && hcloud firewall delete "$PREFIX" >/dev/null
hcloud ssh-key describe "$PREFIX" >/dev/null 2>&1 && hcloud ssh-key delete "$PREFIX" >/dev/null
rm -rf .state
# What is left of every dev cluster, this one and others: each bills by
# the hour.
hcloud server list --selector "$LABEL" -o columns=name,age,labels
hcloud volume list --selector "$LABEL"
