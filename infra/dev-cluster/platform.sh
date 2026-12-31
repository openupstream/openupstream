#!/usr/bin/env bash
# Bootstraps the platform on the dev cluster, after operators.sh, ingress.sh
# and garage.sh. On a single-node cluster madAuth and the control plane run
# once instead of twice in two compute Sites, and Databases get no standby
# (decision 112):
#
# 1. the platform Project's Databases (PLATFORM in sdk/src/internal.ts):
#    the control plane's and madAuth's, with one reconcile pass from this
#    machine;
# 2. madAuth with its sidecar, its signing key and webhook secret generated
#    once, its e-mails sent through Amazon SES with the AWS CLI profile
#    openupstream-ses (MAIL=log writes them to the sidecar's log instead);
# 3. the control plane, which migrates and seeds the platform rows, so from
#    then on the operator owns those Databases too; it manages Buckets in
#    Garage with the admin token garage.sh left it, and encrypts Secrets
#    with a key-encryption key generated once (secrets-kek);
# 4. the dashboard (nginx with its static files) and the public hostname
#    (after ingress.sh): the dashboard at https://$PLATFORM_DOMAIN, madAuth
#    under /auth and the API under /api, with a certificate from
#    CLUSTER_ISSUER; with SIGNUP=closed also the waitlist under
#    https://$PLATFORM_DOMAIN/waitlist, which the website's form posts to;
# 5. the Databases operator, reconciling every 30 s with rows from the
#    control plane;
# 6. the Routes operator, turning the routing table into Traefik objects
#    every 30 s;
# 7. the Services operator, running every Service as a Deployment under
#    gVisor every 30 s;
# 8. the CPU agent on each compute node, every pod's CPU total for metering
#    (decision 115);
# 9. the bandwidth agent on each compute node, which keeps the customers'
#    pods from filling the node's uplink (decision 122). UPLINK_MBIT is the
#    nodes' uplink speed in Mbit/s, for nodes whose interface reports none
#    (VMs) or more than the line carries; unset, the interface's own.
# 10. the Functions runner (decision 159) in its namespace, with an empty
#    configuration (a Secret) created once, and the Functions operator,
#    which writes it from the control plane's Functions (decision 217).
#
# Images come from GHCR, pinned by digest: by default the ones built for the
# current commit (.github/workflows/images.yml). Override with IMAGE_TAG, a
# commit that has all four images: none from before the function runner's
# image (decision 159) can be installed with this script.
#
# Needs: KUBECONFIG, kubectl, curl, jq, node, aws (for MAIL=ses).
set -euo pipefail

cd "$(dirname "$0")"
ROOT=$(git rev-parse --show-toplevel)
source ./lib.sh
# This machine runs the repository's code below (step 1, madAuth's keys);
# checked first, since load_layout may record a cluster id.
check_build "$ROOT"
load_layout
load_domains
IMAGE_TAG=${IMAGE_TAG:-$(git rev-parse HEAD)}
# On a cluster marked for one branch, the images are that branch's too.
check_deploy_source "$ROOT" "$IMAGE_TAG"
# The DatabaseConfig for the cluster's layout (database_config in lib.sh).
CONFIG=$(mktemp)
trap 'rm -f "$CONFIG"' EXIT
database_config >"$CONFIG"
PLATFORM_NS=project-00000000-0000-4000-8000-000000000002
PLATFORM_DB=db-00000000-0000-4000-8000-000000000003
AUTH_DB=db-00000000-0000-4000-8000-000000000004
# madAuth's public URL: the issuer of its tokens, and the only app origin.
MADAUTH_ISSUER=https://$PLATFORM_DOMAIN
# Passkeys belong to the console's own host (decision 222), so no other page
# under the parent domain can ask for them. Permanent once users have
# passkeys: moving the console to another host locks out those who sign in
# with a passkey alone until an admin resets their sign-in.
PASSKEY_RP_ID=$PLATFORM_DOMAIN
# The browser's address for madAuth's sessions (decision 224): the last entry
# of X-Forwarded-For, which Traefik appends with the address it saw at the
# node's hostPort and which no client can set (decision 214).
MADAUTH_CLIENT_IP_HEADER=x-forwarded-for
MAIL=${MAIL:-ses}
MAIL_FROM=${MAIL_FROM:-no-reply@openupstream.com}
SES_PROFILE=${SES_PROFILE:-openupstream-ses}
# Without a billing service every Account may create Resources. With one,
# e.g. NEW_ACCOUNT_HOLDS=payment-method and BILLING_CALLERS set to its
# ServiceAccount (ARCHITECTURE.md, decision 78).
NEW_ACCOUNT_HOLDS=${NEW_ACCOUNT_HOLDS:-}
# DNS hosting (decisions 246 and 256; docs/self-hosting.md, section 5): the
# two nameserver names customers delegate to, comma-separated, and the
# bunny.net key of the operator that serves the zones, in a file of its own
# since it should be one that may only manage DNS zones. Empty: no DNS
# hosting, and zones served before stay at bunny.net as they are.
DNS_NAMESERVERS=${DNS_NAMESERVERS:-}
DNS_KEY_FILE=${DNS_KEY_FILE:-$HOME/.config/openupstream/bunny-dns-key}
[[ -z $DNS_NAMESERVERS || -s $DNS_KEY_FILE ]] ||
  { echo "DNS_NAMESERVERS needs a bunny.net API key for DNS zones in $DNS_KEY_FILE (or DNS_KEY_FILE)" >&2; exit 1; }
BILLING_CALLERS=${BILLING_CALLERS:-}
# The memory of each Functions runner replica, request and limit, in MiB
# (decision 237): 2048 unless a dev cluster short of memory sets less, as
# set now, else as the cluster recorded it (below, at the runner), so a
# later run keeps it. All but 512 MiB of it is the pool the running
# requests reserve from (decision 227), which must hold the largest
# Function (512 MB), so at least 1024.
FUNCTION_RUNNER_MEMORY_MB=${FUNCTION_RUNNER_MEMORY_MB:-}
check_runner_memory() {
  [[ $FUNCTION_RUNNER_MEMORY_MB =~ ^[1-9][0-9]{3,4}$ && $FUNCTION_RUNNER_MEMORY_MB -ge 1024 ]] ||
    { echo "FUNCTION_RUNNER_MEMORY_MB must be a number of MiB, at least 1024 (default 2048), not '$FUNCTION_RUNNER_MEMORY_MB'" >&2; exit 1; }
}
[[ -z $FUNCTION_RUNNER_MEMORY_MB ]] || check_runner_memory
# Who may sign up (decision 86). Open by default, as for anyone running
# openupstream themselves. The hosted service sets SIGNUP=closed until it
# can invoice: madAuth then refuses new users except the addresses and
# @domains in SIGNUP_ALLOW, and the control plane serves the waitlist
# under https://$PLATFORM_DOMAIN/waitlist (decision 215). Its form is a
# page of the website at WEBSITE_URL (a Bucket of an ordinary Project,
# https://openupstream.com for the hosted service), which also has the
# privacy notice and the Impressum the waitlist's pages and e-mails link
# to; the website asks the API whether sign-up is open and offers the
# waitlist or sign-up. The waitlist also needs MAIL=ses or log for its
# confirmation e-mails.
SIGNUP=${SIGNUP:-open}
SIGNUP_ALLOW=${SIGNUP_ALLOW:-}
WEBSITE_URL=${WEBSITE_URL:-}
case $SIGNUP in
  open) ;;
  closed)
    [[ $WEBSITE_URL =~ ^https?://[^/]+/?$ ]] ||
      { echo "SIGNUP=closed needs WEBSITE_URL, the website with the waitlist form, e.g. https://openupstream.com" >&2; exit 1; }
    [[ $MAIL == ses || $MAIL == log ]] || { echo "SIGNUP=closed needs MAIL=ses or MAIL=log for the waitlist's e-mails" >&2; exit 1; } ;;
  *) echo "SIGNUP must be open or closed" >&2; exit 1 ;;
esac
# With sign-up open too, the dashboard links the website's privacy notice
# and Impressum (GET /v1/legal, decision 226); without WEBSITE_URL it links
# neither, and the control plane refuses a malformed one.
[[ -z $WEBSITE_URL || $WEBSITE_URL =~ ^https?://[^/]+/?$ ]] ||
  { echo "WEBSITE_URL must be the website's address, e.g. https://openupstream.com" >&2; exit 1; }
WEBSITE_URL=${WEBSITE_URL%/}
# Mail, e-mail for customers (ARCHITECTURE.md, decision 240), is off
# without MAIL_HOST_DOMAIN: the domain its hosts and DKIM keys live under,
# whose two DKIM records the Platform page shows (docs/self-hosting.md).
MAIL_HOST_DOMAIN=${MAIL_HOST_DOMAIN:-}
[[ -z $MAIL_HOST_DOMAIN || $MAIL_HOST_DOMAIN =~ ^([a-z0-9-]+\.)+[a-z]{2,}$ ]] ||
  { echo "MAIL_HOST_DOMAIN must be a domain name, e.g. oupmail.net" >&2; exit 1; }
# INITIAL_ADMIN_EMAIL makes that user madAuth's first admin once they sign
# in; an admin registers the CLI (infra/madauth/register-cli.sh), whose
# client ID then goes into CLI_CLIENT_ID for `oup login` (decision 87).
INITIAL_ADMIN_EMAIL=${INITIAL_ADMIN_EMAIL:-}
CLI_CLIENT_ID=${CLI_CLIENT_ID:-}

# Anonymous, like the cluster's pull: fails while a package is not public.
digest() { # image name → image@sha256:…
  local repo="openupstream/$1" token digest
  token=$(curl -fsS "https://ghcr.io/token?scope=repository:$repo:pull" | jq -r .token) ||
    { echo "ghcr.io/$repo is not public" >&2; exit 1; }
  digest=$(curl -fsSI -H "Authorization: Bearer $token" \
    -H "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json" \
    "https://ghcr.io/v2/$repo/manifests/$IMAGE_TAG" | tr -d '\r' | awk -F': ' 'tolower($1) == "docker-content-digest" {print $2}')
  [[ -n $digest ]] || { echo "no $repo:$IMAGE_TAG on GHCR, or it is not public" >&2; exit 1; }
  echo "ghcr.io/$repo@$digest"
}
CONTROL_PLANE_IMAGE=$(digest control-plane)
OPERATORS_IMAGE=$(digest operators)
DASHBOARD_IMAGE=$(digest dashboard)
FUNCTION_RUNNER_IMAGE=$(digest function-runner)
echo "control plane:   $CONTROL_PLANE_IMAGE"
echo "operators:       $OPERATORS_IMAGE"
echo "dashboard:       $DASHBOARD_IMAGE"
echo "function runner: $FUNCTION_RUNNER_IMAGE"

(cd "$ROOT/operators" && npx tsx scripts/reconcile-databases.ts --platform "$CONFIG" >/dev/null)
kubectl -n "$PLATFORM_NS" wait "cluster/$PLATFORM_DB" "cluster/$AUTH_DB" --for=condition=Ready --timeout=10m

# madAuth's keys: generated once, kept in the cluster only. The signing key
# is a private ES256 JWK, as `madauth generate-key` makes it.
if ! kubectl -n "$PLATFORM_NS" get secret madauth >/dev/null 2>&1; then
  (cd "$ROOT/control-plane" && node --input-type=module -e "
    import { calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
    import { randomBytes } from 'node:crypto';
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const jwk = await exportJWK(privateKey);
    const key = { ...jwk, alg: 'ES256', kid: await calculateJwkThumbprint(jwk) };
    console.log(JSON.stringify({ apiVersion: 'v1', kind: 'Secret', type: 'Opaque',
      metadata: { name: 'madauth', namespace: '$PLATFORM_NS' },
      stringData: { MADAUTH_SIGNING_KEY: JSON.stringify(key), WEBHOOK_SECRET: 'whsec_' + randomBytes(32).toString('base64') } }));
  ") | kubectl apply -f - >/dev/null
fi
kubectl -n "$PLATFORM_NS" create configmap madauth-config --dry-run=client -o yaml \
  --from-literal=MADAUTH_ISSUER="$MADAUTH_ISSUER" \
  --from-literal=ALLOWED_ORIGINS="$MADAUTH_ISSUER" \
  --from-literal=PASSKEY_RP_ID="$PASSKEY_RP_ID" \
  --from-literal=CLIENT_IP_HEADER="$MADAUTH_CLIENT_IP_HEADER" \
  --from-literal=WEBHOOK_EVENTS=email.send_verification,email.send_password_reset,email.send_already_registered,email.send_password_reset_no_password,email.send_signin_link,user.signing_up,user.deleted,user.api_key_revoked \
  --from-literal=MAIL="$MAIL" \
  --from-literal=MAIL_FROM="$MAIL_FROM" \
  --from-literal=SES_REGION="${SES_REGION:-eu-central-1}" \
  --from-literal=SIGNUP="$SIGNUP" \
  --from-literal=SIGNUP_ALLOW="$SIGNUP_ALLOW" \
  --from-literal=SIGNUP_MESSAGE="Sign-up is not open yet.${WEBSITE_URL:+ Leave your e-mail address at $WEBSITE_URL/waitlist/ to hear when it is.}" \
  ${INITIAL_ADMIN_EMAIL:+--from-literal=INITIAL_ADMIN_EMAIL="$INITIAL_ADMIN_EMAIL"} | kubectl apply -f - >/dev/null
if [[ $MAIL == ses ]]; then
  # The send-only key (docs/self-hosting.md, section 6), straight from the
  # profile into the Secret. Read first: set -e does not see a failure
  # inside $(…) in an argument.
  SES_KEY_ID=$(aws configure get aws_access_key_id --profile "$SES_PROFILE")
  SES_SECRET=$(aws configure get aws_secret_access_key --profile "$SES_PROFILE")
  kubectl -n "$PLATFORM_NS" create secret generic madauth-ses --dry-run=client -o yaml \
    --from-literal=AWS_ACCESS_KEY_ID="$SES_KEY_ID" --from-literal=AWS_SECRET_ACCESS_KEY="$SES_SECRET" |
    kubectl apply -f - >/dev/null
  unset SES_KEY_ID SES_SECRET
fi
# Pods read their ConfigMap once, at start: a hash of it in the pod template
# rolls them out when a run of this script changes it (e.g. CLI_CLIENT_ID),
# and only then.
config_rollout() { # deployment, configmap
  local hash
  hash=$(kubectl -n "$PLATFORM_NS" get configmap "$2" -o jsonpath='{.data}' | shasum | cut -c1-16)
  kubectl -n "$PLATFORM_NS" patch deployment "$1" >/dev/null \
    -p "{\"spec\": {\"template\": {\"metadata\": {\"annotations\": {\"openupstream.io/config-hash\": \"$hash\"}}}}}"
}

# The manifests run two replicas in two different compute Sites;
# SITE_REPLICAS replaces that. Fails if a manifest no longer has that line, rather than
# silently running the multi-node count.
replicas() {
  local manifest
  manifest=$(sed "s#^  replicas: 2\$#  replicas: $SITE_REPLICAS#")
  grep -q "^  replicas: $SITE_REPLICAS\$" <<<"$manifest" ||
    { echo "no '  replicas: 2' in the manifest to set to $SITE_REPLICAS" >&2; return 1; }
  printf '%s\n' "$manifest"
}

# The runner's manifest has production's memory, 2 GiB a replica with a
# pool of 1536 MB; FUNCTION_RUNNER_MEMORY_MB replaces both (decision 237).
# Fails if the manifest no longer has those lines, as replicas does.
runner_memory() {
  local manifest pool=$((FUNCTION_RUNNER_MEMORY_MB - 512))
  manifest=$(sed -e "s#^\( *requests: {cpu: 100m, memory: \)2Gi}\$#\1${FUNCTION_RUNNER_MEMORY_MB}Mi}#" \
    -e "s#^\( *limits: {memory: \)2Gi}\$#\1${FUNCTION_RUNNER_MEMORY_MB}Mi}#" \
    -e "s#{name: MEMORY_POOL_MB, value: \"1536\"}#{name: MEMORY_POOL_MB, value: \"$pool\"}#")
  [[ $(grep -c "memory: ${FUNCTION_RUNNER_MEMORY_MB}Mi}\$" <<<"$manifest") -eq 2 ]] &&
    grep -q "{name: MEMORY_POOL_MB, value: \"$pool\"}" <<<"$manifest" ||
    { echo "no 2Gi request and limit or MEMORY_POOL_MB 1536 in the runner's manifest to set" >&2; return 1; }
  printf '%s\n' "$manifest"
}

sed "s#ghcr.io/openupstream/control-plane:main#$CONTROL_PLANE_IMAGE#" "$ROOT/infra/madauth/madauth.yaml" | replicas |
  kubectl apply -f - >/dev/null
config_rollout madauth madauth-config
kubectl -n "$PLATFORM_NS" rollout status deployment/madauth --timeout=5m

# The key-encryption key for Secrets (ARCHITECTURE.md, "Secrets"): created
# once and never replaced, since every Project's data key is wrapped by it.
if ! kubectl -n "$PLATFORM_NS" get secret secrets-kek >/dev/null 2>&1; then
  kubectl -n "$PLATFORM_NS" create secret generic secrets-kek --dry-run=client -o yaml \
    --from-literal=SECRETS_KEK_ID="kek-$(date -u +%Y%m%d)" \
    --from-literal=SECRETS_KEK="$(openssl rand -base64 32)" | kubectl apply -f - >/dev/null
fi

# The platform's Prometheus, which monitoring.sh installs before this step:
# what Resources use now, for the API and the dashboard (decision 124),
# metering (decision 114) and storage auto-grow (decision 111). Without it
# none of the three works; run this again after monitoring.sh.
PROMETHEUS_URL=""
if kubectl -n monitoring get service kube-prometheus-stack-prometheus >/dev/null 2>&1; then
  PROMETHEUS_URL=http://kube-prometheus-stack-prometheus.monitoring.svc:9090
else
  echo "no Prometheus (run monitoring.sh, then this again): usage is not shown, metered or grown on" >&2
fi
# A single node's local-path volumes are directories of its disk: they
# report that disk's use and cannot grow, so storage does not grow by itself
# there and a Database's disk use is read from Postgres (decisions 112, 124).
DATABASE_VOLUMES=dedicated
[[ $LAYOUT == single-node ]] && DATABASE_VOLUMES=shared
kubectl -n "$PLATFORM_NS" create configmap control-plane-config --dry-run=client -o yaml \
  --from-literal=AUTH_ISSUER="$MADAUTH_ISSUER" \
  --from-literal=MADAUTH_URL="http://madauth.$PLATFORM_NS.svc:8787" \
  --from-literal=BACKUP_BUCKET="$(jq -r .backup.bucket "$CONFIG")" \
  --from-literal=BACKUP_PREFIX="$(jq -r .backup.prefix "$CONFIG")" \
  --from-literal=BACKUP_RETENTION="$(jq -r .backup.retention "$CONFIG")" \
  --from-literal=NEW_ACCOUNT_HOLDS="$NEW_ACCOUNT_HOLDS" \
  --from-literal=BILLING_CALLERS="$BILLING_CALLERS" \
  --from-literal=DNS_NAMESERVERS="$DNS_NAMESERVERS" \
  --from-literal=DNS_ZONES_PER_ACCOUNT="${DNS_ZONES_PER_ACCOUNT:-}" \
  --from-literal=DNS_RECORDS_PER_ZONE="${DNS_RECORDS_PER_ZONE:-}" \
  --from-literal=GARAGE_ADMIN_URL=http://garage.garage.svc:3903 \
  --from-literal=GARAGE_S3_URL=http://garage.garage.svc:3900 \
  --from-literal=CUSTOMER_DOMAIN="$CUSTOMER_DOMAIN" \
  --from-literal=PLATFORM_DOMAIN="$PLATFORM_DOMAIN" \
  --from-literal=CLI_CLIENT_ID="${CLI_CLIENT_ID:-}" \
  --from-literal=PROMETHEUS_URL="$PROMETHEUS_URL" \
  --from-literal=DATABASE_VOLUMES="$DATABASE_VOLUMES" \
  --from-literal=SIGNUP="$SIGNUP" \
  --from-literal=WEBSITE_URL="$WEBSITE_URL" \
  --from-literal=MAIL_HOST_DOMAIN="$MAIL_HOST_DOMAIN" \
  --from-literal=MAIL="$MAIL" \
  --from-literal=MAIL_FROM="$MAIL_FROM" \
  --from-literal=SES_REGION="${SES_REGION:-eu-central-1}" | kubectl apply -f - >/dev/null
sed "s#ghcr.io/openupstream/control-plane:main#$CONTROL_PLANE_IMAGE#" "$ROOT/control-plane/deploy/control-plane.yaml" | replicas |
  kubectl apply -f - >/dev/null
config_rollout control-plane control-plane-config
kubectl -n "$PLATFORM_NS" rollout status deployment/control-plane --timeout=5m

# The dashboard: static files, no settings.
sed "s#ghcr.io/openupstream/dashboard:main#$DASHBOARD_IMAGE#" "$ROOT/dashboard/deploy/dashboard.yaml" | replicas |
  kubectl apply -f - >/dev/null
kubectl -n "$PLATFORM_NS" rollout status deployment/dashboard --timeout=5m

sed -e "s#PLATFORM_DOMAIN#$PLATFORM_DOMAIN#g" -e "s#CLUSTER_ISSUER#$CLUSTER_ISSUER#g" "$ROOT/infra/ingress/platform-routes.yaml" |
  kubectl apply -f - >/dev/null
kubectl -n "$PLATFORM_NS" wait certificate/platform --for=condition=Ready --timeout=10m
if [[ $SIGNUP == closed ]]; then
  sed "s#PLATFORM_DOMAIN#$PLATFORM_DOMAIN#g" "$ROOT/infra/ingress/waitlist-route.yaml" | kubectl apply -f - >/dev/null
else
  kubectl delete -f "$ROOT/infra/ingress/waitlist-route.yaml" --ignore-not-found >/dev/null
fi
# Before decision 215 the waitlist had a host of its own with this
# certificate; its DNS record, if any, is left to remove in bunny.net.
kubectl -n "$PLATFORM_NS" delete certificate waitlist --ignore-not-found >/dev/null

kubectl apply -f "$ROOT/operators/deploy/databases-rbac.yaml" >/dev/null
kubectl -n openupstream-system create configmap databases-operator-config --dry-run=client -o yaml \
  --from-file=database-config.json="$CONFIG" | kubectl apply -f - >/dev/null
sed "s#ghcr.io/openupstream/operators:main#$OPERATORS_IMAGE#" "$ROOT/operators/deploy/databases-operator.yaml" |
  kubectl apply -f - >/dev/null
kubectl -n openupstream-system rollout status deployment/databases-operator --timeout=5m
kubectl -n openupstream-system logs deployment/databases-operator --tail=3

kubectl apply -f "$ROOT/operators/deploy/routes-rbac.yaml" >/dev/null
sed -e "s#ghcr.io/openupstream/operators:main#$OPERATORS_IMAGE#" -e "s#value: CLUSTER_ISSUER#value: $CLUSTER_ISSUER#" \
  "$ROOT/operators/deploy/routes-operator.yaml" |
  kubectl apply -f - >/dev/null
kubectl -n openupstream-system rollout status deployment/routes-operator --timeout=5m

kubectl apply -f "$ROOT/operators/deploy/services-rbac.yaml" >/dev/null
sed "s#ghcr.io/openupstream/operators:main#$OPERATORS_IMAGE#" "$ROOT/operators/deploy/services-operator.yaml" |
  kubectl apply -f - >/dev/null
kubectl -n openupstream-system rollout status deployment/services-operator --timeout=5m

kubectl apply -f "$ROOT/operators/deploy/jobs-rbac.yaml" >/dev/null
sed "s#ghcr.io/openupstream/operators:main#$OPERATORS_IMAGE#" "$ROOT/operators/deploy/jobs-operator.yaml" |
  kubectl apply -f - >/dev/null
kubectl -n openupstream-system rollout status deployment/jobs-operator --timeout=5m

# The CPU agent on each compute node, for metering (decision 115).
sed "s#ghcr.io/openupstream/operators:main#$OPERATORS_IMAGE#" "$ROOT/operators/deploy/cpu-agent.yaml" |
  kubectl apply -f - >/dev/null
kubectl -n openupstream-system rollout status daemonset/cpu-agent --timeout=5m

# The bandwidth agent on each compute node, which keeps the customers' pods
# from filling the node's uplink (decision 122).
sed -e "s#ghcr.io/openupstream/operators:main#$OPERATORS_IMAGE#" \
  -e "s#{name: UPLINK_MBIT, value: \"\"}#{name: UPLINK_MBIT, value: \"${UPLINK_MBIT:-}\"}#" \
  "$ROOT/operators/deploy/bandwidth-agent.yaml" |
  kubectl apply -f - >/dev/null
kubectl -n openupstream-system rollout status daemonset/bandwidth-agent --timeout=5m

# The Functions runner (decision 159). Its configuration, a Secret since it
# carries the Functions' Secrets (decision 217), is created empty once and
# then belongs to the Functions operator, so a run of this script never
# takes a Function away; the manifest does not carry it. The ConfigMap it
# was before goes once no pod mounts it.
kubectl create namespace function-runner --dry-run=client -o yaml | kubectl apply -f - >/dev/null
if ! kubectl -n function-runner get secret function-runner-config >/dev/null 2>&1; then
  kubectl -n function-runner create secret generic function-runner-config \
    --from-literal=functions.json='{"functions": {}}' >/dev/null
fi
# Its memory as set now, else as recorded, else production's.
FUNCTION_RUNNER_MEMORY_MB=${FUNCTION_RUNNER_MEMORY_MB:-$(kubectl -n function-runner get configmap function-runner-settings --ignore-not-found -o jsonpath='{.data.memoryMb}')}
FUNCTION_RUNNER_MEMORY_MB=${FUNCTION_RUNNER_MEMORY_MB:-2048}
# Again, for a recorded size someone edited.
check_runner_memory
kubectl -n function-runner create configmap function-runner-settings --dry-run=client -o yaml \
  --from-literal=memoryMb="$FUNCTION_RUNNER_MEMORY_MB" | kubectl apply -f - >/dev/null
echo "function runner: $FUNCTION_RUNNER_MEMORY_MB MiB a replica"
sed "s#ghcr.io/openupstream/function-runner:main#$FUNCTION_RUNNER_IMAGE#" "$ROOT/infra/function-runner/function-runner.yaml" | replicas | runner_memory |
  kubectl apply -f - >/dev/null
kubectl -n function-runner rollout status deployment/function-runner --timeout=5m
kubectl -n function-runner delete configmap function-runner-config --ignore-not-found >/dev/null

# The Functions operator, which writes the runner's configuration and its
# NetworkPolicies (decision 217); after the runner, whose namespace holds
# the operator's Role.
kubectl apply -f "$ROOT/operators/deploy/functions-rbac.yaml" >/dev/null
sed "s#ghcr.io/openupstream/operators:main#$OPERATORS_IMAGE#" "$ROOT/operators/deploy/functions-operator.yaml" |
  kubectl apply -f - >/dev/null
kubectl -n openupstream-system rollout status deployment/functions-operator --timeout=5m

# The DNS operator, only with DNS hosting (decision 256).
if [[ -n $DNS_NAMESERVERS ]]; then
  kubectl apply -f "$ROOT/operators/deploy/dns-rbac.yaml" >/dev/null
  kubectl -n openupstream-system create secret generic dns-provider --dry-run=client -o yaml \
    --from-literal=BUNNY_API_KEY="$(tr -d ' \n\r' <"$DNS_KEY_FILE")" | kubectl apply -f - >/dev/null
  sed -e "s#ghcr.io/openupstream/operators:main#$OPERATORS_IMAGE#" -e "s#value: DNS_NAMESERVERS#value: \"$DNS_NAMESERVERS\"#" \
    "$ROOT/operators/deploy/dns-operator.yaml" |
    kubectl apply -f - >/dev/null
  # A changed key reaches the pod only when it starts.
  kubectl -n openupstream-system rollout restart deployment/dns-operator >/dev/null
  kubectl -n openupstream-system rollout status deployment/dns-operator --timeout=5m
else
  kubectl -n openupstream-system delete deployment dns-operator --ignore-not-found >/dev/null
  kubectl -n openupstream-system delete secret dns-provider --ignore-not-found >/dev/null
fi

# Mail's senders, one per pool that has a mail node: a node with the labels
# openupstream.io/mail-pool, mail-address and mail-hostname, set by hand
# (docs/self-hosting.md, "Mail"). A pool without one is sent by the other.
if [[ -n $MAIL_HOST_DOMAIN ]]; then
  sed "s#ghcr.io/openupstream/operators:main#$OPERATORS_IMAGE#" "$ROOT/operators/deploy/mail-sender.yaml" |
    kubectl apply -f - >/dev/null
  kubectl -n openupstream-system rollout status daemonset/mail-address-agent --timeout=5m
  senders=0
  for pool in main probation; do
    if [[ -n $(kubectl get nodes -l "openupstream.io/mail-pool=$pool" -o name) ]]; then
      sed -e "s#ghcr.io/openupstream/operators:main#$OPERATORS_IMAGE#" -e "s#POOL_NAME#$pool#g" \
        "$ROOT/operators/deploy/mail-sender-deployment.yaml" | kubectl apply -f - >/dev/null
      kubectl -n openupstream-system rollout status "deployment/mail-sender-$pool" --timeout=5m
      senders=$((senders + 1))
    else
      kubectl -n openupstream-system delete deployment "mail-sender-$pool" --ignore-not-found >/dev/null
    fi
  done
  [[ $senders -gt 0 ]] ||
    echo "no node has the label openupstream.io/mail-pool: Mail queues messages and sends none (docs/self-hosting.md, Mail)" >&2
fi
