#!/usr/bin/env bash
# A cluster for a load test, with the Incus host to itself (ARCHITECTURE.md,
# decision 208). The long-lived cluster takes only `main` (decision 176)
# and carries apps whose own work would show in the numbers, so a load
# test gets three VMs of its own at the long-lived cluster's sizes, takes
# any commit (a branch, or origin/main), and is deleted afterwards.
# Anything else a branch needs a cluster for runs on a Hetzner dev cluster
# of its own (../dev-cluster-hetzner), which stops nothing here.
#
#   ./load-test-cluster.sh up <name>
#   ./load-test-cluster.sh down <name>
#
# <name> is pr-<number> for the pull request, or issue-<number> before one
# exists. The VMs are oup-<name>-site-1 … -3 (MAIN_PREFIX in front), and
# the k3s token and kubeconfig are in the main checkout's .state-<name>,
# which every git worktree on this machine finds (STATE names another).
#
# `up` takes the host lease (lease.sh; held by someone else: exit code 3,
# or WAIT_MINUTES to wait), stops the long-lived cluster (power.sh: its
# Databases hibernated, nothing lost, its apps down) and creates the VMs
# with up.sh. No update, snapshot or start of another cluster runs while
# the lease is held. Then install the platform:
#
#   PLATFORM_DOMAIN=<name>.<the long-lived cluster's> CUSTOMER_DOMAIN=<name>.<the long-lived cluster's> \
#     ../dev-cluster/install-multi-node.sh
#
# `down` deletes the VMs, volumes, state folder and DNS records
# (PLATFORM_DOMAIN and CUSTOMER_DOMAIN as installed, or SKIP_DNS=1), starts
# the long-lived cluster, wakes its Databases and releases the lease. It
# also puts the host back after a holder whose lease expired. The lease
# lasts LEASE_HOURS (default 3): renew it (`./lease.sh renew <name>`)
# during a longer test.
set -euo pipefail

cd "$(dirname "$0")"
source ./lib.sh

usage() { echo "usage: ./load-test-cluster.sh up|down <name>" >&2; exit 2; }
ACTION=${1:-}
NAME=${2:-}
[[ $NAME =~ ^[a-z0-9][a-z0-9-]*$ && $# -eq 2 ]] || usage

# STATE is the load test cluster's folder here; the long-lived cluster's
# is always the main checkout's (MAIN_STATE names another).
MAIN_STATE=${MAIN_STATE:-$(STATE='' state_dir)}
TEST_STATE=${STATE:-$(dirname "$MAIN_STATE")/.state-$NAME}
long_lived() { PREFIX=$MAIN_PREFIX STATE=$MAIN_STATE KUBECONFIG=$MAIN_STATE/kubeconfig "$@"; }
load_test() { PREFIX=$MAIN_PREFIX-$NAME STATE=$TEST_STATE "$@"; }

case $ACTION in
  up)
    ./lease.sh take "$NAME"
    # Stopped VMs stay stopped on a second run.
    if [[ $(PREFIX=$MAIN_PREFIX vm_state "${SITES[0]}" | jq -r .status) != Stopped ]]; then
      echo "stopping the long-lived cluster ($MAIN_PREFIX)"
      long_lived ./power.sh stop
    fi
    DEPLOY_BRANCH='' load_test ./up.sh
    echo "the lease lasts until $(./lease.sh show | sed 's/.* until //'); put the host back with: ./load-test-cluster.sh down $NAME"
    ;;
  down)
    read -r holder expires <<<"$(lease_read)"
    if [[ ${holder:-} != "$NAME" ]]; then
      echo "$NAME does not hold the host lease${holder:+ ($holder does)}: nothing to put back" >&2
      exit 1
    fi
    YES=1 load_test ./down.sh
    # The lease goes last, so a run that fails on the way is finished by
    # running it again.
    echo "starting the long-lived cluster ($MAIN_PREFIX)"
    LEASE_HOLDER=$NAME long_lived ./power.sh start
    incus query -X DELETE "$R/1.0/profiles/$LEASE" >/dev/null
    ;;
  *) usage ;;
esac
