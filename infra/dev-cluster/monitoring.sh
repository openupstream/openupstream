#!/usr/bin/env bash
# The platform's own monitoring, after garage.sh and before platform.sh,
# which points the control plane at this Prometheus for the usage the API
# shows, metering and storage growth (ARCHITECTURE.md, "Observability and
# customer logs"; decisions 106, 107 and 124). Part of every install:
#
# 1. kube-prometheus-stack: Prometheus and Alertmanager twice, in two
#    compute Sites (SITE_REPLICAS), Grafana, node-exporter, kube-state-metrics, with alerts by e-mail
#    through SES and the Watchdog pinged to healthchecks.io;
# 2. the platform's scrape targets, alert rules and Grafana dashboards
#    (infra/monitoring);
# 3. Loki with its chunks in a Garage bucket of its own, and Alloy shipping
#    the platform's namespaces' logs to it.
#
# On a single-node cluster Prometheus, Alertmanager and Loki run once, Loki
# with one copy (decision 112).
#
# ALERT_EMAIL is where alerts go (never committed). The healthchecks.io ping
# URL is read from HEALTHCHECKS_URL_FILE, the SES key from the AWS profile
# SES_PROFILE (docs/self-hosting.md, sections 6 and 10). Without ALERT_EMAIL
# nothing is sent and none of the three is needed: the metrics are collected
# and the rules evaluated, and the alerts show in Alertmanager only.
#
# A dev cluster may run less (decision 190), each recorded in the ConfigMap
# monitoring-settings and kept by later runs unless set again:
# PROMETHEUS_REPLICAS=1 runs one Prometheus instead of SITE_REPLICAS (and
# deletes the volume of the one it stops), PLATFORM_LOGS=off runs no Loki
# and Alloy (and deletes their release and volumes; the bucket stays), and
# GRAFANA=off runs no Grafana. Metering, storage growth, the usage and the
# capacity page need Prometheus only.
#
# Needs: KUBECONFIG, kubectl, helm, and with ALERT_EMAIL node and aws.
set -euo pipefail

cd "$(dirname "$0")"
ROOT=$(git rev-parse --show-toplevel)
source ./lib.sh
load_layout
# One Loki and one copy per Site up to three: min(3, Sites), which is 3 in
# multi-node (check_sites refuses fewer Sites, ADR-0007).
LOKI_REPLICAS=3
[[ $LAYOUT == single-node ]] && LOKI_REPLICAS=1
NS=monitoring
ALERT_EMAIL=${ALERT_EMAIL:-}
HEALTHCHECKS_URL_FILE=${HEALTHCHECKS_URL_FILE:-$HOME/.config/openupstream/healthchecks-ping-url-dev}
SES_PROFILE=${SES_PROFILE:-openupstream-ses}
SES_REGION=${SES_REGION:-eu-central-1}
LOKI_BUCKET=openupstream.platform-logs

# What runs, as set now, else as recorded, else everything.
kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
recorded() { kubectl -n "$NS" get configmap monitoring-settings --ignore-not-found -o jsonpath="{.data.$1}"; }
PROMETHEUS_REPLICAS=${PROMETHEUS_REPLICAS:-$(recorded prometheusReplicas)}
PROMETHEUS_REPLICAS=${PROMETHEUS_REPLICAS:-$SITE_REPLICAS}
PLATFORM_LOGS=${PLATFORM_LOGS:-$(recorded platformLogs)}
PLATFORM_LOGS=${PLATFORM_LOGS:-on}
GRAFANA=${GRAFANA:-$(recorded grafana)}
GRAFANA=${GRAFANA:-on}
[[ $PROMETHEUS_REPLICAS =~ ^[1-9]$ && $PROMETHEUS_REPLICAS -le $SITE_REPLICAS ]] ||
  { echo "PROMETHEUS_REPLICAS must be 1 to $SITE_REPLICAS (one per compute Site)" >&2; exit 1; }
[[ $PLATFORM_LOGS == on || $PLATFORM_LOGS == off ]] || { echo "PLATFORM_LOGS must be on or off" >&2; exit 1; }
[[ $GRAFANA == on || $GRAFANA == off ]] || { echo "GRAFANA must be on or off" >&2; exit 1; }
kubectl -n "$NS" create configmap monitoring-settings --dry-run=client -o yaml \
  --from-literal=prometheusReplicas="$PROMETHEUS_REPLICAS" \
  --from-literal=platformLogs="$PLATFORM_LOGS" \
  --from-literal=grafana="$GRAFANA" | kubectl apply -f - >/dev/null
echo "monitoring: $PROMETHEUS_REPLICAS Prometheus, platform logs $PLATFORM_LOGS, Grafana $GRAFANA"
GRAFANA_CHARTS=https://grafana.github.io/helm-charts

[[ -z $ALERT_EMAIL || -s $HEALTHCHECKS_URL_FILE ]] ||
  { echo "no healthchecks.io ping URL in $HEALTHCHECKS_URL_FILE (docs/self-hosting.md, section 10)" >&2; exit 1; }

# Each Project's NetworkPolicy database-metrics admits Prometheus's pods in
# this namespace (created above) to its Databases' metrics ports
# (operators/src/kubernetes.ts).

# With alerts: Alertmanager's SMTP password, derived from the send-only SES
# key, and the ping URL, straight from their files into the Secret. Read
# first: set -e does not see a failure inside $(…) in an argument.
ALERTS=(-f "$ROOT/infra/monitoring/no-alerts-values.yaml")
if [[ -n $ALERT_EMAIL ]]; then
  SES_KEY_ID=$(aws configure get aws_access_key_id --profile "$SES_PROFILE")
  SMTP_PASSWORD=$(aws configure get aws_secret_access_key --profile "$SES_PROFILE" | node "$ROOT/infra/monitoring/ses-smtp-password.mjs" "$SES_REGION")
  kubectl -n "$NS" create secret generic alertmanager-credentials --dry-run=client -o yaml \
    --from-literal=smtp-password="$SMTP_PASSWORD" \
    --from-literal=watchdog-url="$(tr -d ' \n\r' <"$HEALTHCHECKS_URL_FILE")" | kubectl apply -f - >/dev/null
  ALERTS=(--set-string alerts.email="$ALERT_EMAIL" --set-string alerts.smtpUser="$SES_KEY_ID" --set-string alerts.sesRegion="$SES_REGION")
  unset SMTP_PASSWORD SES_KEY_ID
else
  echo "no ALERT_EMAIL: alerts are not sent anywhere"
fi

# Grafana's admin password, generated once and kept in the cluster.
if [[ $GRAFANA == on ]] && ! kubectl -n "$NS" get secret grafana-admin >/dev/null 2>&1; then
  kubectl -n "$NS" create secret generic grafana-admin \
    --from-literal=admin-user=admin --from-literal=admin-password="$(openssl rand -base64 24)" >/dev/null
fi

# Never empty: bash 3.2 (macOS) refuses an empty array's "${…[@]}" under set -u.
LESS=(--set prometheus.prometheusSpec.replicas="$PROMETHEUS_REPLICAS")
[[ $PLATFORM_LOGS == off ]] && LESS+=(-f "$ROOT/infra/monitoring/no-logs-values.yaml")
[[ $GRAFANA == off ]] && LESS+=(--set grafana.enabled=false)
helm upgrade --install kube-prometheus-stack oci://ghcr.io/prometheus-community/charts/kube-prometheus-stack --version 93.1.1 \
  -n "$NS" -f "$ROOT/infra/monitoring/kube-prometheus-stack-values.yaml" \
  "${ALERTS[@]}" "${LESS[@]}" \
  --set alertmanager.alertmanagerSpec.replicas="$SITE_REPLICAS" \
  --wait --timeout 10m >/dev/null
# The volume of a Prometheus no longer run: its data is the other's copy.
for ((i = PROMETHEUS_REPLICAS; i < SITE_REPLICAS; i++)); do
  kubectl -n "$NS" delete pvc "prometheus-kube-prometheus-stack-prometheus-db-prometheus-kube-prometheus-stack-prometheus-$i" \
    --ignore-not-found --wait=false >/dev/null
done
kubectl apply -f "$ROOT/infra/monitoring/scrape.yaml" >/dev/null
# A Database has a primary and a standby: as many instances as SITE_REPLICAS.
sed "s#DATABASE_INSTANCES#$SITE_REPLICAS#" "$ROOT/infra/monitoring/rules.yaml" | kubectl apply -f - >/dev/null
# Customer alerts: evaluated here, shown in the customer's Project (decision 199).
kubectl apply -f "$ROOT/infra/monitoring/customer-rules.yaml" >/dev/null
# The platform's Grafana dashboards: one ConfigMap each, which Grafana's
# sidecar loads by its label (Grafana keeps nothing of its own, persistence off).
if [[ $GRAFANA == on ]]; then
  for dashboard in "$ROOT"/infra/monitoring/dashboards/*.json; do
    name=grafana-dashboard-$(basename "$dashboard" .json)
    kubectl create configmap "$name" -n "$NS" --from-file="$(basename "$dashboard")=$dashboard" --dry-run=client -o yaml \
      | kubectl label --local -f - grafana_dashboard=1 -o yaml | kubectl apply -f - >/dev/null
  done
fi

# Without platform logs: Loki and Alloy go, with Loki's volumes. Its bucket
# and key in Garage stay, so turning the logs on again finds them.
if [[ $PLATFORM_LOGS == off ]]; then
  for release in alloy loki; do
    if helm -n "$NS" status "$release" >/dev/null 2>&1; then
      helm -n "$NS" uninstall "$release" --wait --timeout 5m >/dev/null
    fi
  done
  kubectl -n "$NS" delete pvc -l app.kubernetes.io/name=loki --ignore-not-found --wait=false >/dev/null
  kubectl -n "$NS" get pods -o wide
  exit 0
fi

# Loki's bucket and its own key, created once through the garage CLI. The
# name has a dot, which customers' Bucket names cannot.
garage() { kubectl -n garage exec garage-0 -- /garage "$@"; }
if ! garage bucket info "$LOKI_BUCKET" >/dev/null 2>&1; then
  garage bucket create "$LOKI_BUCKET" >/dev/null
  garage key create loki >/dev/null
  garage bucket allow --read --write --key loki "$LOKI_BUCKET" >/dev/null
fi
key=$(garage key info --show-secret loki)
key_id=$(awk '/Key ID:/ {print $NF}' <<<"$key")
key_secret=$(awk '/Secret key:/ {print $NF}' <<<"$key")
unset key
[[ -n $key_id && -n $key_secret ]] || { echo "could not read the key 'loki' from garage key info" >&2; exit 1; }
kubectl -n "$NS" create secret generic loki-s3 --dry-run=client -o yaml \
  --from-literal=S3_ACCESS_KEY_ID="$key_id" \
  --from-literal=S3_SECRET_ACCESS_KEY="$key_secret" | kubectl apply -f - >/dev/null
unset key_id key_secret

helm upgrade --install loki loki --repo "$GRAFANA_CHARTS" --version 7.5.0 \
  -n "$NS" -f "$ROOT/infra/monitoring/loki-values.yaml" \
  --set singleBinary.replicas="$LOKI_REPLICAS" --set loki.commonConfig.replication_factor="$LOKI_REPLICAS" --wait --timeout 10m >/dev/null
helm upgrade --install alloy alloy --repo "$GRAFANA_CHARTS" --version 1.15.0 \
  -n "$NS" -f "$ROOT/infra/monitoring/alloy-values.yaml" --wait --timeout 5m >/dev/null

kubectl -n "$NS" get pods -o wide
if [[ $GRAFANA == on ]]; then
  echo "Grafana: kubectl -n $NS port-forward svc/kube-prometheus-stack-grafana 3000:80, user admin,"
  echo "password: kubectl -n $NS get secret grafana-admin -o jsonpath='{.data.admin-password}' | base64 -d"
fi
