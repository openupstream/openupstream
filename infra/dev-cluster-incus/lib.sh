# Shared by the scripts of this folder; sourced, not run.

PREFIX=${PREFIX:-oup}
# The three VMs' Site ids, space-separated: two compute Sites, then the
# third, quorum-only one. The defaults claim no location because a Site id
# is permanent (it is stored in node labels, every Database, Service and
# Job row and Garage's layout): set SITES to choose your own once, and give
# the same SITES to every script of this folder. The human name (e.g.
# "Minisforum at home") is the Site's description, changed anytime on the
# dashboard's "Sites & nodes" page.
read -r -a SITES <<<"${SITES:-site-1 site-2 site-3}"
QUORUM_SITE=${SITES[2]:-}
POOL=${POOL:-default}
# `remote:` in front of every instance, pool and API path when the host is
# an Incus remote, nothing on the host itself.
R=${INCUS_REMOTE:+$INCUS_REMOTE:}

# Where the cluster's k3s token and kubeconfig are kept: the main checkout's
# infra/dev-cluster-incus/.state, also when a script runs in another git
# worktree, so every checkout on this machine reaches the cluster with the
# same file (decision 176). STATE names another folder; outside a git
# checkout it is .state beside the scripts.
state_dir() {
  local common
  if [[ -n ${STATE:-} ]]; then
    echo "$STATE"
  elif common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null); then
    echo "$(dirname "$common")/infra/dev-cluster-incus/.state"
  else
    echo "$PWD/.state"
  fi
}

instance() { echo "$R$PREFIX-$1"; }   # site → instance, as incus takes it
volume_name() { echo "$PREFIX-$1-lvm"; } # compute site → its block volume

# The VM's IPv4 address on the home network, from its state in the Incus
# API (stdin): the first global one on an ethX or enpX interface, so k3s's
# own interfaces (cni0, flannel-wg) never count.
vm_ipv4() {
  jq -r '[.network // {} | to_entries[] | select(.key | test("^(eth|en)")) |
    .value.addresses[] | select(.family == "inet" and .scope == "global") | .address][0] // empty'
}
# Runs a check every 2 s until it succeeds; gives up after WAIT_SECONDS
# (default 300) with what it waited for: until_ok "description" command...
until_ok() {
  local what=$1 deadline=$((SECONDS + ${WAIT_SECONDS:-300}))
  shift
  until "$@"; do
    ((SECONDS < deadline)) || { echo "gave up waiting for $what" >&2; exit 1; }
    sleep 2
  done
}
vm_state() { incus query "$R/1.0/instances/$PREFIX-$1/state"; } # site → state JSON

# Stopping and starting a whole cluster (snapshot.sh, power.sh). They read
# the cluster through KUBECONFIG, which the caller sets.
DATABASES=clusters.postgresql.cnpg.io
# On the Databases this script hibernated, so it wakes only those, not one
# someone hibernated on purpose. A snapshot keeps the label with them.
MARK=openupstream.io/snapshot-hibernated

no_postgres() {
  local pods
  pods=$(kubectl get pods -A -l cnpg.io/podRole=instance -o name) || return 1
  [[ -z $pods ]]
}
# Databases exist once the platform is installed; before that, nothing to do.
databases() { [[ -f $KUBECONFIG && -n $(kubectl get "$DATABASES" -A -o name 2>/dev/null) ]]; }
hibernate() {
  databases || return 0
  echo "hibernating the Databases"
  local namespace name
  kubectl get "$DATABASES" -A -o json |
    jq -r '.items[] | select(.metadata.annotations["cnpg.io/hibernation"] != "on") | "\(.metadata.namespace) \(.metadata.name)"' |
    while read -r namespace name; do
      kubectl -n "$namespace" label "$DATABASES" "$name" "$MARK=true" --overwrite >/dev/null
      kubectl -n "$namespace" annotate "$DATABASES" "$name" cnpg.io/hibernation=on --overwrite >/dev/null
    done
  until_ok "every Postgres instance to stop" no_postgres
}
# The snapshot (or a failed attempt) left the Databases hibernated. Right
# after a start the API, and then CloudNativePG's admission webhook, refuse
# for a while, so both are retried.
api_ready() { kubectl get --raw /readyz >/dev/null 2>&1; }
unhibernate() {
  local marked
  marked=$(kubectl get "$DATABASES" -A -l "$MARK" -o name 2>/dev/null) || return 1
  [[ -z $marked ]] && return 0
  kubectl annotate "$DATABASES" -A -l "$MARK" cnpg.io/hibernation=off --overwrite >/dev/null 2>&1 &&
    kubectl label "$DATABASES" -A -l "$MARK" "$MARK-" >/dev/null 2>&1
}
wake() {
  [[ -f $KUBECONFIG ]] || return 0
  lease_blocks && return 0
  until_ok "the Kubernetes API" api_ready
  echo "waking the Databases"
  until_ok "CloudNativePG to accept the wake-up" unhibernate
}
# All three at once, so the cluster goes down in one step; then each must
# report Stopped, or the snapshot would be of a running VM.
stop_all() {
  local site
  for site in "${SITES[@]}"; do incus stop "$(instance "$site")" 2>/dev/null & done
  wait
  for site in "${SITES[@]}"; do
    [[ $(vm_state "$site" | jq -r .status) == Stopped ]] ||
      { echo "$(instance "$site") did not stop" >&2; return 1; }
  done
}
# Not under someone else's host lease: a snapshot that was under way when a
# load test took the host leaves its VMs stopped, and the load test's
# `down` starts them.
start_all() {
  if lease_blocks; then
    echo "not starting the VMs: the host is leased to $LEASE_BLOCKER for a load test, whose end starts them" >&2
    return 0
  fi
  for site in "${SITES[@]}"; do incus start "$(instance "$site")" 2>/dev/null || true; done
}

# The host lease (decision 208): one Incus profile on the host, created by
# whoever has the host to itself for a load test (lease.sh,
# load-test-cluster.sh). Its config names the holder (the load test
# cluster's name, e.g. pr-212) and when the lease expires (seconds since
# 1970).
LEASE=${LEASE:-oup-host-lease}
MAIN_PREFIX=${MAIN_PREFIX:-oup}
# Prints "holder expires", or nothing when the lease is free.
lease_read() {
  incus query "$R/1.0/profiles/$LEASE" 2>/dev/null |
    jq -r '.config // {} | select(."user.holder") | "\(."user.holder") \(."user.expires")"' 2>/dev/null || true
}
# The other clusters' VMs stay stopped while someone holds the host:
# refuses for every cluster but the holder's own, unless the holder itself
# asks (LEASE_HOLDER, as load-test-cluster.sh does when it gives the host
# back).
# Succeeds when someone else holds the host; LEASE_BLOCKER says who and
# until when.
lease_blocks() {
  local holder expires
  read -r holder expires <<<"$(lease_read)"
  [[ -n ${holder:-} && $PREFIX != "$MAIN_PREFIX-$holder" && ${LEASE_HOLDER:-} != "$holder" ]] || return 1
  LEASE_BLOCKER="$holder until $(date -r "$expires" 2>/dev/null || date -d "@$expires")"
}
refuse_during_lease() {
  lease_blocks || return 0
  echo "the host is leased to $LEASE_BLOCKER for a load test:" \
    "the other clusters stay stopped meanwhile (./lease.sh show)" >&2
  exit 1
}
# A free lease and a host that does not answer both read as nothing:
# lease.sh asks this first.
host_answers() { incus query "$R/1.0" >/dev/null 2>&1; }
