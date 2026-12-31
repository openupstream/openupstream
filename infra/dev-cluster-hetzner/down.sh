#!/usr/bin/env bash
# Deletes everything up.sh created for this checkout's cluster (servers,
# their volumes, firewall, SSH key, local state) and the DNS records that
# ../dev-cluster/ingress.sh and garage.sh created. Which cluster that is,
# up.sh wrote into .state/; another
# session's cluster, with another name, is left alone. To delete a cluster
# from another checkout, give NAME (or PREFIX and the domains) as for
# up.sh: this checkout's .state then stays, unless it is that cluster's.
set -euo pipefail

cd "$(dirname "$0")"
STATE_PREFIX=$(cat .state/prefix 2>/dev/null || true)
NAME=${NAME:-}
PREFIX=${PREFIX:-}
if [[ -z $NAME && -z $PREFIX ]]; then
  # This checkout's cluster; one made before up.sh wrote the name is oup-dev.
  PREFIX=${STATE_PREFIX:-oup-dev}
  NAME=$(cat .state/name 2>/dev/null || true)
elif [[ -z $PREFIX ]]; then
  PREFIX=oup-dev-$NAME
elif [[ -z $NAME && $PREFIX == oup-dev-* ]]; then
  NAME=${PREFIX#oup-dev-}
fi
# .state is used and removed only when it is this cluster's: naming another
# cluster here leaves this checkout's own alone.
OWN_STATE=0
[[ ! -d .state || ${STATE_PREFIX:-oup-dev} != "$PREFIX" ]] || OWN_STATE=1
LABEL="openupstream=dev"
SELECTORS=("$LABEL,cluster=$PREFIX")
# A cluster made before the cluster label existed carries the first only.
[[ $PREFIX != oup-dev ]] || SELECTORS+=("$LABEL,!cluster")
# A named cluster was installed on domains with its name in front (up.sh
# prints them); without them the default cluster's records would go.
if [[ -n $NAME ]]; then
  export PLATFORM_DOMAIN=${PLATFORM_DOMAIN:-$NAME.dev.openupstream.com}
  export CUSTOMER_DOMAIN=${CUSTOMER_DOMAIN:-$NAME.dev.openupstream.app}
elif [[ $PREFIX != oup-dev && ( -z ${PLATFORM_DOMAIN:-} || -z ${CUSTOMER_DOMAIN:-} ) ]]; then
  echo "set PLATFORM_DOMAIN and CUSTOMER_DOMAIN as $PREFIX was installed: the defaults are the cluster oup-dev's" >&2
  exit 1
fi
# A listing that fails inside `for … in $(…)` does not stop the script, so
# without this check an hcloud that cannot reach the project (expired
# token, wrong context) would delete nothing and still remove .state,
# leaving the servers billing under a name this checkout forgot.
if ! hcloud server list -o noheader >/dev/null; then
  echo "hcloud cannot list the servers (hcloud context list): nothing deleted" >&2
  exit 1
fi
# The DNS records first: they point at the servers' addresses. It never
# fails, so a failure there cannot keep the servers running (and billing).
kubeconfig=
[[ $OWN_STATE == 0 ]] || kubeconfig=$PWD/.state/kubeconfig
KUBECONFIG=$kubeconfig ../dev-cluster/dns-delete-all.sh || true
for selector in "${SELECTORS[@]}"; do
  # Listed into a variable, so a listing that fails stops the script.
  servers=$(hcloud server list --selector "$selector" -o noheader -o columns=name)
  for name in $servers; do
    echo "deleting $name"
    hcloud server delete "$name" >/dev/null
  done
  # Detached with their servers; a volume left behind would bill on.
  volumes=$(hcloud volume list --selector "$selector" -o noheader -o columns=name)
  for name in $volumes; do
    echo "deleting volume $name"
    hcloud volume delete "$name" >/dev/null
  done
done
# Servers and volumes are gone, so nothing bills any more: the reservation
# becomes the cost (decision 261). A failure there must not stop the rest.
./budget.sh settle "$PREFIX" || echo "the cost of $PREFIX is not recorded: run ./budget.sh settle $PREFIX" >&2
# up.sh applies the firewall to this cluster's label selector, which
# Hetzner counts as a use even once the servers are gone: deleting it
# before removing every selector fails with resource_in_use.
if firewall=$(hcloud firewall describe "$PREFIX" -o json 2>/dev/null); then
  jq -r '.applied_to[]? | select(.type == "label_selector") | .label_selector.selector' <<<"$firewall" |
    while read -r selector; do
      hcloud firewall remove-from-resource "$PREFIX" --type label_selector --label-selector "$selector" >/dev/null
    done
  hcloud firewall delete "$PREFIX" >/dev/null
fi
hcloud ssh-key describe "$PREFIX" >/dev/null 2>&1 && hcloud ssh-key delete "$PREFIX" >/dev/null
[[ $OWN_STATE == 0 ]] || rm -rf .state
# What is left of every dev cluster, this one and others: each bills by
# the hour.
hcloud server list --selector "$LABEL" -o columns=name,age,labels
hcloud volume list --selector "$LABEL"
