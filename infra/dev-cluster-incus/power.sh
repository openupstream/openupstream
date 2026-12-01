#!/usr/bin/env bash
# Stops or starts all three VMs of a cluster together, without a snapshot:
#
#   ./power.sh stop    hibernate the Databases, stop the VMs
#   ./power.sh start   start the VMs, wake the Databases
#
# For a change of the VMs' sizes (`incus config set <vm> limits.memory=…`
# takes effect at the next start), and for load-test-cluster.sh, which
# stops the long-lived cluster while a load test has the host to itself. The Databases
# are hibernated first and woken afterwards, as snapshot.sh does and for
# its reasons. Needs kubectl and the state folder's kubeconfig (KUBECONFIG).
set -euo pipefail

cd "$(dirname "$0")"
source ./lib.sh
export KUBECONFIG=${KUBECONFIG:-$(state_dir)/kubeconfig}

case ${1:-} in
  stop)
    # A failed stop leaves no half-stopped cluster behind.
    trap 'code=$?; [[ $code == 0 ]] || { echo "stop failed; starting the VMs and waking the Databases again" >&2; start_all; wake; }' EXIT
    hibernate
    stop_all
    ;;
  start)
    refuse_during_lease
    start_all
    wake
    ;;
  *) echo "usage: ./power.sh stop|start" >&2; exit 2 ;;
esac
