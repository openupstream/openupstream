#!/usr/bin/env bash
# A cluster of its own for a branch, on the same host as the long-lived one
# (ARCHITECTURE.md, decision 207): the long-lived cluster takes only `main`
# (decision 176), so a branch that needs a cluster gets three VMs of its
# own, takes any commit, and is deleted after the test.
#
#   ./branch-cluster.sh up <name> [--exclusive]
#   ./branch-cluster.sh down <name>
#
# <name> is pr-<number> for the pull request, or issue-<number> before one
# exists. The VMs are oup-<name>-site-1 … -3 (MAIN_PREFIX in front), and
# the k3s token and kubeconfig are in the main checkout's .state-<name>,
# which every git worktree on this machine finds.
#
# `up` takes the host lease (lease.sh) first: the host has room for one
# branch cluster beside the long-lived one, so a second session waits
# (WAIT_MINUTES) or fails with who holds it. The VMs are small (4 + 4 + 2
# GiB; COMPUTE_MEMORY and the other sizes of up.sh change them). Install
# the platform with the lean monitoring, or it does not fit:
#
#   PROMETHEUS_REPLICAS=1 PLATFORM_LOGS=off GRAFANA=off \
#     PLATFORM_DOMAIN=<name>.<the main cluster's> CUSTOMER_DOMAIN=<name>.<the main cluster's> \
#     ../dev-cluster/install-multi-node.sh
#
# With --exclusive, for a load test, the lease is exclusive: the long-lived
# cluster is stopped first (power.sh, its Databases hibernated, nothing
# lost) and the branch cluster gets up.sh's full sizes. No main update,
# snapshot or start runs meanwhile; `down` starts the long-lived cluster
# again.
#
# `down` deletes the VMs, volumes, state folder and DNS records
# (PLATFORM_DOMAIN and CUSTOMER_DOMAIN as installed, or SKIP_DNS=1), starts
# the long-lived cluster if it was stopped, and releases the lease. It also
# cleans up after a holder whose lease expired. The lease lasts LEASE_HOURS
# (default 3): renew it (`./lease.sh renew <name>`) during a longer test.
set -euo pipefail

cd "$(dirname "$0")"
source ./lib.sh

usage() { echo "usage: ./branch-cluster.sh up <name> [--exclusive] | down <name>" >&2; exit 2; }
ACTION=${1:-}
NAME=${2:-}
[[ $NAME =~ ^[a-z0-9][a-z0-9-]*$ ]] || usage
case ${3:-} in
  '') MODE=cluster ;;
  --exclusive) MODE=exclusive ;;
  *) usage ;;
esac

# STATE is the branch cluster's folder here; the long-lived cluster's is
# always the main checkout's (MAIN_STATE names another).
MAIN_STATE=${MAIN_STATE:-$(STATE='' state_dir)}
BRANCH_STATE=${STATE:-$(dirname "$MAIN_STATE")/.state-$NAME}
main() { PREFIX=$MAIN_PREFIX STATE=$MAIN_STATE KUBECONFIG=$MAIN_STATE/kubeconfig "$@"; }
branch() { PREFIX=$MAIN_PREFIX-$NAME STATE=$BRANCH_STATE "$@"; }

case $ACTION in
  up)
    ./lease.sh take "$NAME" "$MODE"
    if [[ $MODE == exclusive ]]; then
      # Stopped VMs stay stopped on a second run.
      if [[ $(PREFIX=$MAIN_PREFIX vm_state "${SITES[0]}" | jq -r .status) != Stopped ]]; then
        echo "stopping the long-lived cluster ($MAIN_PREFIX)"
        main ./power.sh stop
      fi
      DEPLOY_BRANCH='' branch ./up.sh
    else
      DEPLOY_BRANCH='' COMPUTE_CPUS=${COMPUTE_CPUS:-4} COMPUTE_MEMORY=${COMPUTE_MEMORY:-4GiB} \
        QUORUM_MEMORY=${QUORUM_MEMORY:-2GiB} ROOT_SIZE=${ROOT_SIZE:-30GiB} VOLUME_SIZE=${VOLUME_SIZE:-20GiB} \
        branch ./up.sh
    fi
    echo "the lease lasts until $(./lease.sh show | sed 's/.* until //'); delete the cluster with: ./branch-cluster.sh down $NAME"
    ;;
  down)
    read -r holder mode expires <<<"$(lease_read)"
    if [[ -n ${holder:-} && $holder != "$NAME" ]]; then
      echo "the host lease is held by $holder, not $NAME" >&2
      exit 1
    fi
    YES=1 branch ./down.sh
    # The lease goes last, so a run that fails on the way is finished by
    # running it again.
    if [[ ${mode:-} == exclusive ]]; then
      echo "starting the long-lived cluster ($MAIN_PREFIX)"
      LEASE_HOLDER=$NAME main ./power.sh start
    fi
    [[ -z ${holder:-} ]] || incus query -X DELETE "$R/1.0/profiles/$LEASE" >/dev/null
    ;;
  *) usage ;;
esac
