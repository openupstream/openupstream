#!/usr/bin/env bash
# The host lease (ARCHITECTURE.md, decision 208): a load test needs the
# Incus host to itself, so whoever runs one holds the lease, and the other
# clusters on the host stay stopped meanwhile. One holder at a time.
# load-test-cluster.sh takes and releases it; by hand:
#
#   ./lease.sh take <holder>
#   ./lease.sh renew <holder>
#   ./lease.sh release <holder>
#   ./lease.sh show
#
# <holder> is the load test cluster's name, e.g. pr-212. The lease is the
# Incus profile LEASE (default oup-host-lease) on the host: creating a
# profile fails when it exists, which makes taking it atomic for every
# machine that reaches the host, and it is there while every cluster is
# stopped. It lasts LEASE_HOURS (default 3) from take or renew.
#
# take exits 3 while someone else holds it (WAIT_MINUTES=n tries again every
# minute for that long) and 4 when their lease has expired: then their
# cluster may still be there and the long-lived one stopped, and
# `./load-test-cluster.sh down <their holder>` puts the host back. Taking
# it again as the holder renews it.
set -euo pipefail

cd "$(dirname "$0")"
source ./lib.sh

usage() { echo "usage: ./lease.sh take|renew|release <holder> | show" >&2; exit 2; }
ACTION=${1:-}
HOLDER=${2:-}
[[ $ACTION == show || $HOLDER =~ ^[a-z0-9][a-z0-9-]*$ ]] || usage

host_answers || { echo "the Incus host does not answer: is INCUS_REMOTE set and the host reachable?" >&2; exit 1; }

at() { date -r "$1" '+%Y-%m-%d %H:%M' 2>/dev/null || date -d "@$1" '+%Y-%m-%d %H:%M'; }
body() { # the profile with a new expiry
  jq -n --arg name "$LEASE" --arg holder "$HOLDER" \
    --arg expires "$(($(date +%s) + ${LEASE_HOURS:-3} * 3600))" \
    '{name: $name, description: "openupstream host lease (infra/dev-cluster-incus/lease.sh)",
      config: {"user.holder": $holder, "user.expires": $expires}}'
}
renew() { incus query -X PUT -d "$(body)" "$R/1.0/profiles/$LEASE" >/dev/null; }
try_take() {
  local holder expires
  incus query -X POST -d "$(body)" "$R/1.0/profiles" >/dev/null 2>&1 && return 0
  read -r holder expires <<<"$(lease_read)"
  if [[ -z ${holder:-} ]]; then
    # Released since the attempt above: once more.
    incus query -X POST -d "$(body)" "$R/1.0/profiles" >/dev/null 2>&1 && return 0
    echo "cannot create the profile $LEASE on the host, and no lease is there" >&2
    exit 1
  fi
  if [[ $holder == "$HOLDER" ]]; then
    renew || { echo "could not renew the lease" >&2; exit 1; }
    return 0
  fi
  if (($(date +%s) >= expires)); then
    echo "the lease of $holder expired $(at "$expires"). Its cluster may still be there and the long-lived one stopped:" \
      "./load-test-cluster.sh down $holder (with its domains, or SKIP_DNS=1) puts the host back" >&2
    exit 4
  fi
  HELD="held by $holder until $(at "$expires")"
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
    echo "$HOLDER holds the host lease"
    ;;
  renew | release)
    read -r holder expires <<<"$(lease_read)"
    if [[ ${holder:-} != "$HOLDER" ]]; then
      # Releasing a free lease is not an error: nothing to give back.
      [[ $ACTION == release && -z ${holder:-} ]] && exit 0
      echo "$HOLDER does not hold the host lease${holder:+ ($holder does)}" >&2
      exit 1
    fi
    if [[ $ACTION == renew ]]; then
      renew
    else
      incus query -X DELETE "$R/1.0/profiles/$LEASE" >/dev/null
    fi
    ;;
  show)
    read -r holder expires <<<"$(lease_read)"
    if [[ -z ${holder:-} ]]; then
      echo free
    else
      echo "$holder until $(at "$expires")$( (($(date +%s) >= expires)) && echo ' (expired)')"
    fi
    ;;
  *) usage ;;
esac
