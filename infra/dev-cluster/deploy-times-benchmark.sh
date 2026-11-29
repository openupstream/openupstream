#!/usr/bin/env bash
# Deploys test Services the ways customers do, so the deploy times
# (ARCHITECTURE.md, decision 177) have samples of every kind, then prints
# each deploy's steps from the control plane's `service_deploys`.
# For a throwaway dev cluster: it creates and deletes Services and a Job
# named bench-* in the Project OUP_PROJECT.
#
# Cases, each one `oup service deploy`, which waits until running:
#   web-new        a new Service, an image no node has
#   web-same       a new Variable: a new pod, the image already there
#   web-image      another image (a cold pull)
#   web-scale      2 replicas: one new pod next to the old one
#   web-two        a new Variable on 2 replicas: a rollout of two pods
#   worker-new     a worker (no port, so no readiness probe; 10 s before available)
#   worker-same    a new Variable on the worker
#   pre-new        a Service with a pre-deploy Job (a 3 s run)
#   pre-same       a new Variable on it: run, then rollout
#
# Needs: KUBECONFIG, kubectl, jq, the built CLI (npm run build), and for
# it OUP_API_KEY, OUP_API_URL and OUP_PROJECT. ROUNDS repeats the cases
# that keep the image (default 1).
set -euo pipefail

cd "$(dirname "$0")"
ROOT=$(git rev-parse --show-toplevel)
OUP=(node "$ROOT/cli/dist/index.js")
ROUNDS=${ROUNDS:-1}
WEB=nginxinc/nginx-unprivileged
: "${OUP_API_KEY:?}" "${OUP_API_URL:?}" "${OUP_PROJECT:?}"

started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
case_() { # name, then the oup arguments; prints how long oup waited
  local name=$1 t0 t1
  shift
  t0=$(date +%s)
  "${OUP[@]}" "$@" >/dev/null
  t1=$(date +%s)
  printf '%-12s oup waited %3d s\n' "$name" $((t1 - t0))
}

"${OUP[@]}" service delete bench-web >/dev/null 2>&1 || true
"${OUP[@]}" service delete bench-worker >/dev/null 2>&1 || true
"${OUP[@]}" service delete bench-pre >/dev/null 2>&1 || true

case_ web-new service deploy bench-web --image "$WEB:1.27-alpine" --port 8080
for round in $(seq "$ROUNDS"); do
  case_ web-same service deploy bench-web --image "$WEB:1.27-alpine" --set-env "ROUND=a$round"
done
case_ web-image service deploy bench-web --image "$WEB:1.26-alpine"
case_ web-scale service deploy bench-web --image "$WEB:1.26-alpine" --replicas 2
for round in $(seq "$ROUNDS"); do
  case_ web-two service deploy bench-web --image "$WEB:1.26-alpine" --set-env "ROUND=b$round"
done

case_ worker-new service deploy bench-worker --image "$WEB:1.27-alpine" --no-port
for round in $(seq "$ROUNDS"); do
  case_ worker-same service deploy bench-worker --image "$WEB:1.27-alpine" --set-env "ROUND=c$round"
done

"${OUP[@]}" job deploy bench-migrate --image busybox:1.36 -- sh -c 'sleep 3' >/dev/null
case_ pre-new service deploy bench-pre --image "$WEB:1.27-alpine" --port 8080 --pre-deploy bench-migrate
for round in $(seq "$ROUNDS"); do
  case_ pre-same service deploy bench-pre --image "$WEB:1.27-alpine" --set-env "ROUND=d$round"
done

# The steps as the deploy-times pass recorded them: give it one pass to close the last one.
sleep 5
platform=project-00000000-0000-4000-8000-000000000002
# The control plane's Database is the platform's first (ADR-0007), its database `app`.
primary=$(kubectl -n "$platform" get pods -l cnpg.io/cluster=db-00000000-0000-4000-8000-000000000003,cnpg.io/instanceRole=primary -o name)
# Seconds of an interval, blank when unknown and never below 0, as the pass counts them
# (Kubernetes keeps whole seconds, so a pod can carry the second before the change).
secs() { echo "round(case when ($1) is null then null else greatest(0, extract(epoch from $1)) end::numeric, 1)"; }
kubectl -n "$platform" exec "$primary" -c postgres -- psql -d app -P pager=off -c "
  select s.name, d.outcome, d.new_pods as pods,
         $(secs 'd.stored_at - d.requested_at') as registry,
         $(secs 'd.pre_deploy_started_at - d.stored_at') as pre_wait,
         $(secs 'd.pre_deploy_finished_at - d.pre_deploy_started_at') as pre_run,
         $(secs 'd.pods_created_at - coalesce(d.pre_deploy_finished_at, d.stored_at)') as operator,
         $(secs 'd.scheduled_at - d.pods_created_at') as sched,
         round(d.image_pull_seconds::numeric, 1) as pull,
         round(case when d.started_at is null then null
                    else greatest(0, extract(epoch from d.started_at - d.scheduled_at) - coalesce(d.image_pull_seconds, 0)) end::numeric, 1) as start,
         $(secs 'd.ready_at - d.started_at') as ready,
         $(secs 'd.last_ready_at - d.ready_at') as more,
         $(secs 'd.finished_at - coalesce(d.last_ready_at, d.pre_deploy_finished_at, d.stored_at)') as compl,
         $(secs 'd.finished_at - d.requested_at') as total
  from service_deploys d left join services s on s.id = d.service_id
  where d.requested_at >= '$started' order by d.id"
