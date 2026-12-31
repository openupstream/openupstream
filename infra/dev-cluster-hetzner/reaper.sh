#!/usr/bin/env bash
# Deletes Hetzner dev clusters that are past their reserved hours, so a
# forgotten one does not bill on (ARCHITECTURE.md, decision 263). A launchd
# job runs it every 10 minutes on the maintainer's Mac.
#
#   ./reaper.sh install      copy the scripts it needs and start the job
#                            (again after a change to them, from `main`)
#   ./reaper.sh uninstall    stop the job and remove the copy
#   ./reaper.sh check        is it running, with these scripts?
#   ./reaper.sh run          delete the overdue clusters now (the job)
#
# It deletes only clusters with an open entry in budget.sh's ledger, with
# down.sh, GRACE_MINUTES after their hours ended. A test that needs longer
# takes ./budget.sh extend HOURS in time.
#
# The job runs a copy outside the checkouts: a worktree goes away, and the
# main checkout may be on any branch.
set -euo pipefail

cd "$(dirname "$0")"
GRACE_MINUTES=${GRACE_MINUTES:-15}
LABEL=com.openupstream.dev-cluster-reaper
COPY=$HOME/.local/share/openupstream/dev-cluster-reaper
PLIST=$HOME/Library/LaunchAgents/$LABEL.plist
STATE_DIR=${XDG_STATE_HOME:-$HOME/.local/state}/openupstream
LOG=$STATE_DIR/dev-cluster-reaper.log
# down.sh and what it runs, relative to infra/.
FILES=(dev-cluster-hetzner/{reaper,budget,down}.sh dev-cluster/{dns-delete-all,dns,lib}.sh)

fail() { echo "$*" >&2; exit 1; }
job() { echo "gui/$(id -u)/$LABEL"; }
stop_job() {
  launchctl print "$(job)" >/dev/null 2>&1 || return 0
  launchctl bootout "$(job)" || true
  # It returns before the job is gone, and bootstrap fails until then. A
  # job in the middle of a deletion gets the time to stop.
  local tries=0
  while launchctl print "$(job)" >/dev/null 2>&1; do
    tries=$((tries + 1))
    [[ $tries -lt 30 ]] || fail "launchd does not stop $LABEL"
    sleep 1
  done
}

case ${1:-} in
  run)
    failed=0
    # Listed first, so a ledger that cannot be read stops the script.
    clusters=$(./budget.sh overdue "$GRACE_MINUTES")
    for cluster in $clusters; do
      # Its hours may have been extended while the one before was deleted.
      ./budget.sh overdue "$GRACE_MINUTES" | grep -qxF "$cluster" || continue
      # up.sh may have run in another hcloud context: down.sh would find
      # nothing here and close the entry of a cluster that still bills.
      selector=openupstream=dev,cluster=$cluster
      if ! found=$(hcloud server list --selector "$selector" -o noheader -o columns=name &&
        hcloud volume list --selector "$selector" -o noheader -o columns=name) || [[ -z $found ]]; then
        echo "$(date '+%F %T') $cluster is past its reserved hours, but the hcloud context ${HCLOUD_CONTEXT:-in use} shows no servers of it: its entry stays open. Run down.sh in the context that made it" >&2
        failed=1
        continue
      fi
      echo "$(date '+%F %T') $cluster is past its reserved hours: deleting it"
      # down.sh knows the domains of a cluster named oup-dev… only and
      # refuses others without them. A domain in no zone lets it delete the
      # servers; that cluster's DNS records stay.
      domains=()
      [[ $cluster == oup-dev || $cluster == oup-dev-* ]] ||
        domains=(PLATFORM_DOMAIN=unknown.invalid CUSTOMER_DOMAIN=unknown.invalid)
      env NAME= PREFIX="$cluster" ${domains[@]+"${domains[@]}"} ./down.sh </dev/null ||
        { echo "$(date '+%F %T') $cluster is not deleted; the next run tries again" >&2; failed=1; }
    done
    exit "$failed"
    ;;
  install)
    [[ $(uname) == Darwin ]] || fail "the job is a launchd job: macOS only"
    # Pinned, so the job does not follow a later switch to another project.
    context=$(hcloud context active)
    [[ -n $context ]] || fail "hcloud has no active context"
    tools=$(dirname "$(command -v hcloud)"):$(dirname "$(command -v jq)")
    stop_job
    for file in "${FILES[@]}"; do
      mkdir -p "$COPY/$(dirname "$file")"
      cp "../$file" "$COPY/$file"
    done
    mkdir -p "$STATE_DIR" "$(dirname "$PLIST")"
    cat >"$PLIST" <<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$COPY/dev-cluster-hetzner/reaper.sh</string><string>run</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$tools:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HCLOUD_CONTEXT</key><string>$context</string>
    <key>COST_LEDGER</key><string>${COST_LEDGER:-$STATE_DIR/hetzner-costs.csv}</string>
  </dict>
  <key>StartInterval</key><integer>600</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
XML
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
    echo "overdue dev clusters in the hcloud context $context are now deleted (log: $LOG)"
    ;;
  uninstall)
    stop_job
    rm -f "$PLIST"
    rm -rf "$COPY"
    ;;
  check)
    launchctl print "$(job)" >/dev/null 2>&1 ||
      fail "no job deletes overdue dev clusters on this machine: ./reaper.sh install"
    for file in "${FILES[@]}"; do
      cmp -s "../$file" "$COPY/$file" ||
        fail "the job that deletes overdue dev clusters runs another version of $file: ./reaper.sh install, from main"
    done
    echo "the job runs with these scripts"
    ;;
  *) fail "usage: reaper.sh install | uninstall | check | run" ;;
esac
