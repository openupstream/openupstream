#!/usr/bin/env bash
# The daily budget for Hetzner dev clusters (ARCHITECTURE.md, decision 261).
# up.sh reserves a cluster's planned hours here before it creates anything,
# and down.sh replaces the reservation with what the cluster cost.
#
#   ./budget.sh                    every recorded cluster of today, and the open ones
#   ./budget.sh extend HOURS       more hours for this checkout's cluster (or NAME's)
#   ./budget.sh reserve CLUSTER HOURS SERVER_TYPE VOLUMES_GB LOCATION...   (up.sh)
#   ./budget.sh settle CLUSTER                                             (down.sh)
#   ./budget.sh overdue MINUTES    clusters that long past their hours     (reaper.sh)
#
# BUDGET_EUR is the limit per day, 1 by default; an agent sets a higher one
# only with the maintainer's go-ahead. A cluster counts in full on the local
# day it was created.
#
# The ledger is one CSV per machine, outside the checkouts, so every
# worktree's sessions share it. The amounts are estimates from Hetzner's
# list prices and started hours; the invoice is what counts.
set -euo pipefail
# Amounts with a decimal point in every locale: a comma would split a column.
export LC_ALL=C

cd "$(dirname "$0")"
BUDGET_EUR=${BUDGET_EUR:-1}
LEDGER=${COST_LEDGER:-${XDG_STATE_HOME:-$HOME/.local/state}/openupstream/hetzner-costs.csv}
HEADER=day,created_epoch,cluster,eur_per_hour,reserved_hours,state,eur
# Gross prices hcloud does not list (October 2026): the volumes, per GB and
# hour, and a server's IPv4 address, per hour.
VOLUME_GB_HOUR=0.0000625
IPV4_HOUR=0.001

fail() { echo "$*" >&2; exit 1; }
[[ $BUDGET_EUR =~ ^[0-9]+(\.[0-9]+)?$ ]] || fail "BUDGET_EUR must be an amount in euros, e.g. 1 or 1.5"
check_hours() { [[ $1 =~ ^[1-9][0-9]?$ ]] || fail "hours must be a whole number from 1 to 99, not '$1'"; }

mkdir -p "$(dirname "$LEDGER")"
# One session at a time: two that reserve together must not both fit into
# what is left. mkdir is atomic, and macOS has no flock.
LOCK=$LEDGER.lock
tries=0
until mkdir "$LOCK" 2>/dev/null; do
  tries=$((tries + 1))
  [[ $tries -lt 50 ]] || fail "$LOCK is held: if no other budget.sh runs, remove it (rmdir)"
  sleep 0.2
done
trap 'rmdir "$LOCK"' EXIT
[[ -s $LEDGER ]] || echo "$HEADER" >"$LEDGER"

TODAY=$(date +%F)
NOW=$(date +%s)

open_row() { awk -F, -v c="$1" '$3 == c && $6 == "open"' "$LEDGER"; }
is_overdue() { awk -F, -v now="$NOW" '{ exit !(now > $2 + $5 * 3600) }' <<<"$1"; }
day_total() { awk -F, -v d="$1" '$1 == d { sum += $7 } END { printf "%.2f", sum }' "$LEDGER"; }
# day, amount to add → whether it still fits
fits() {
  awk -F, -v d="$1" -v add="$2" -v max="$BUDGET_EUR" \
    '$1 == d { sum += $7 } END { exit !(sum + add <= max + 0.00001) }' "$LEDGER"
}
rewrite() { # awk arguments: the ledger's new content
  awk -F, -v OFS=, "$@" "$LEDGER" >"$LEDGER.new"
  mv "$LEDGER.new" "$LEDGER"
}

case ${1:-show} in
  show)
    awk -F, -v d="$TODAY" 'NR == 1 || $1 == d || $6 == "open"' "$LEDGER"
    echo "today: €$(day_total "$TODAY") of €$BUDGET_EUR ($LEDGER)"
    ;;
  reserve)
    [[ $# -ge 6 ]] || fail "usage: budget.sh reserve CLUSTER HOURS SERVER_TYPE VOLUMES_GB LOCATION..."
    cluster=$2 hours=$3 type=$4 volumes_gb=$5
    shift 5
    check_hours "$hours"
    row=$(open_row "$cluster")
    if [[ -n $row ]]; then
      ! is_overdue "$row" || fail "$cluster is past its reserved hours: ./down.sh, or ./budget.sh extend HOURS"
      echo "$cluster already has its hours reserved"
      exit 0
    fi
    # A forgotten cluster bills on: nothing new until it is dealt with.
    while read -r row; do
      [[ -n $row ]] && is_overdue "$row" || continue
      other=$(cut -d, -f3 <<<"$row")
      fail "$other is past its reserved hours and may still be billing. reaper.sh deletes it 15 to 25 minutes after them where its job runs (./reaper.sh check). Otherwise, if it is yours, delete it (PREFIX or NAME as for up.sh, ./down.sh), which also closes its entry when the servers are already gone; if not, ask the maintainer"
    done < <(awk -F, '$6 == "open"' "$LEDGER")
    prices=$(hcloud server-type describe "$type" -o json) || fail "cannot read the price of $type: nothing created"
    # Fails for a location without a price instead of counting it as free.
    rate=$(jq -r --argjson volumes "$volumes_gb" --argjson volume "$VOLUME_GB_HOUR" --argjson ipv4 "$IPV4_HOUR" '
      (.prices | map({(.location): (.price_hourly.gross | tonumber)}) | add) as $hourly
      | [$ARGS.positional[] | ($hourly[.] // error("no price in " + .)) + $ipv4]
      | add + $volumes * $volume' --args "$@" <<<"$prices") || fail "cannot read the price of $type: nothing created"
    rate=$(awk -v r="$rate" 'BEGIN { printf "%.4f", r }')
    eur=$(awk -v r="$rate" -v h="$hours" 'BEGIN { printf "%.4f", r * h }')
    fits "$TODAY" "$eur" ||
      fail "$cluster for $hours h costs about €$eur, and €$(day_total "$TODAY") of today's €$BUDGET_EUR is used: take fewer HOURS, or ask the maintainer for a higher BUDGET_EUR"
    echo "$TODAY,$NOW,$cluster,$rate,$hours,open,$eur" >>"$LEDGER"
    echo "reserved $hours h for $cluster, about €$eur; today: €$(day_total "$TODAY") of €$BUDGET_EUR"
    ;;
  extend)
    check_hours "${2:-}"
    if [[ -n ${PREFIX:-} ]]; then cluster=$PREFIX
    elif [[ -n ${NAME:-} ]]; then cluster=oup-dev-$NAME
    else cluster=$(cat .state/prefix 2>/dev/null || echo oup-dev); fi
    row=$(open_row "$cluster")
    [[ -n $row ]] || fail "$cluster has no reserved hours"
    IFS=, read -r day _ _ rate _ _ _ <<<"$row"
    fits "$day" "$(awk -v r="$rate" -v h="$2" 'BEGIN { print r * h }')" ||
      fail "$2 h more for $cluster exceed the €$BUDGET_EUR of $day (€$(day_total "$day") used): delete it (./down.sh), or ask the maintainer for a higher BUDGET_EUR"
    rewrite -v c="$cluster" -v h="$2" \
      '$3 == c && $6 == "open" { $5 += h; $7 = sprintf("%.4f", $4 * $5) } { print }'
    echo "$cluster has $2 h more; $day: €$(day_total "$day") of €$BUDGET_EUR"
    ;;
  settle)
    [[ $# -eq 2 ]] || fail "usage: budget.sh settle CLUSTER"
    row=$(open_row "$2")
    [[ -n $row ]] || { echo "$2 has no open entry in $LEDGER"; exit 0; }
    # Hetzner bills every started hour.
    rewrite -v c="$2" -v now="$NOW" '$3 == c && $6 == "open" {
      h = int((now - $2 + 3599) / 3600); if (h < 1) h = 1
      $6 = "deleted"; $7 = sprintf("%.4f", $4 * h) } { print }'
    day=${row%%,*}
    echo "$2 cost about €$(awk -F, -v c="$2" '$3 == c { eur = $7 } END { print eur }' "$LEDGER"); $day: €$(day_total "$day") of €$BUDGET_EUR"
    ;;
  overdue)
    [[ ${2:-} =~ ^[0-9]+$ ]] || fail "usage: budget.sh overdue MINUTES"
    awk -F, -v now="$NOW" -v grace="$2" '$6 == "open" && now > $2 + $5 * 3600 + grace * 60 { print $3 }' "$LEDGER"
    ;;
  *) fail "usage: budget.sh [show | extend HOURS]" ;;
esac
