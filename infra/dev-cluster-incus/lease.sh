#!/usr/bin/env bash
# The host lease (ARCHITECTURE.md, decision 207): whoever puts a second
# cluster on the Incus host, or needs the host to itself, holds it, so
# sessions that work at the same time do not run the host out of memory or
# spoil each other's measurements. One holder at a time.
#
#   ./lease.sh take <holder> [cluster|exclusive]   default cluster
#   ./lease.sh renew <holder>
#   ./lease.sh release <holder>
#   ./lease.sh show
#
# <holder> is the branch cluster's name (branch-cluster.sh), e.g. pr-212.
# The lease is the Incus profile LEASE (default oup-host-lease) on the
# host: creating a profile fails when it exists, which makes taking it
# atomic for every machine that reaches the host. It lasts LEASE_HOURS
# (default 3) from take or renew.
#
# take exits 3 while someone else holds it (WAIT_MINUTES=n tries again every
# minute for that long) and 4 when their lease has expired: then their
# cluster may still be there, and `./branch-cluster.sh down <their holder>`
# removes it and the lease. Taking it again as the holder renews it.
set -euo pipefail

cd "$(dirname "$0")"
source ./lib.sh

usage() { echo "usage: ./lease.sh take <holder> [cluster|exclusive] | renew <holder> | release <holder> | show" >&2; exit 2; }
ACTION=${1:-}
HOLDER=${2:-}
MODE=${3:-cluster}
[[ $ACTION == show || $HOLDER =~ ^[a-z0-9][a-z0-9-]*$ ]] || usage
[[ $MODE == cluster || $MODE == exclusive ]] || usage

at() { date -r "$1" '+%Y-%m-%d %H:%M' 2>/dev/null || date -d "@$1" '+%Y-%m-%d %H:%M'; }
body() { # mode → the profile with a new expiry
  jq -n --arg name "$LEASE" --arg holder "$HOLDER" --arg mode "$1" \
    --arg expires "$(($(date +%s) + ${LEASE_HOURS:-3} * 3600))" \
    '{name: $name, description: "openupstream host lease (infra/dev-cluster-incus/lease.sh)",
      config: {"user.holder": $holder, "user.mode": $mode, "user.expires": $expires}}'
}
renew() { incus query -X PUT -d "$(body "$1")" "$R/1.0/profiles/$LEASE" >/dev/null; }
try_take() {
  local holder mode expires
  incus query -X POST -d "$(body "$MODE")" "$R/1.0/profiles" >/dev/null 2>&1 && return 0
  read -r holder mode expires <<<"$(lease_read)"
  if [[ -z ${holder:-} ]]; then
    echo "cannot create the profile $LEASE, and no lease is there: is the host reachable (INCUS_REMOTE)?" >&2
    exit 1
  fi
  if [[ $holder == "$HOLDER" ]]; then
    [[ $mode == "$MODE" ]] || { echo "$HOLDER holds the lease as $mode, not $MODE: release it first" >&2; exit 1; }
    renew "$MODE"
    return 0
  fi
  if (($(date +%s) >= expires)); then
    echo "the lease of $holder ($mode) expired $(at "$expires"). Its cluster may still be there:" \
      "./branch-cluster.sh down $holder removes it and the lease" >&2
    exit 4
  fi
  HELD="held by $holder ($mode) until $(at "$expires")"
  return 1
}

case $ACTION in
  take)
    deadline=$(($(date +%s) + ${WAIT_MINUTES:-0} * 60))
    until try_take; do
      (($(date +%s) < deadline)) || { echo "the host lease is $HELD" >&2; exit 3; }
      echo "the host lease is $HELD; trying again in a minute" >&2
      sleep 60
    done
    echo "$HOLDER holds the host lease ($MODE)"
    ;;
  renew | release)
    read -r holder mode expires <<<"$(lease_read)"
    if [[ ${holder:-} != "$HOLDER" ]]; then
      # Releasing what one does not hold is not an error: nothing to give back.
      [[ $ACTION == release && -z ${holder:-} ]] && exit 0
      echo "$HOLDER does not hold the host lease${holder:+ ($holder does)}" >&2
      exit 1
    fi
    if [[ $ACTION == renew ]]; then
      renew "$mode"
    else
      incus query -X DELETE "$R/1.0/profiles/$LEASE" >/dev/null
    fi
    ;;
  show)
    read -r holder mode expires <<<"$(lease_read)"
    if [[ -z ${holder:-} ]]; then
      echo free
    else
      echo "$holder $mode until $(at "$expires")$( (($(date +%s) >= expires)) && echo ' (expired)')"
    fi
    ;;
  *) usage ;;
esac
