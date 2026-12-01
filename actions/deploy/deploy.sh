#!/usr/bin/env bash
# The steps of the deploy action (action.yml, ARCHITECTURE.md decision 229,
# ADR-0023) that are more than a call of another action, here so they can
# be tested (deploy.test.mjs):
#
# - `name` prints `repository=` and `registry=` lines for $GITHUB_OUTPUT:
#   IMAGE, or ghcr.io/$GITHUB_REPOSITORY, lowercased, and its registry host.
# - `check` makes sure every named Service and Job exists before anything
#   is built.
# - `deploy` gives each the image just pushed, pinned by digest. Jobs go
#   first, so a Service's pre-deploy Job already runs the new image
#   (decision 173).
#
# `check` and `deploy` read OUP_API_KEY and OUP_PROJECT (and OUP_API_URL if
# set), which `oup` reads itself; SERVICES and JOBS, names separated by
# spaces, commas or newlines; IMAGE_REF, the image as
# `<repository>:<tag>@<digest>`; PULL_USERNAME and PULL_PASSWORD, the
# credentials the platform stores to pull the image, both or neither; WAIT,
# `false` to return before each one is running.
set -euo pipefail
# Names are split on whitespace and commas, never expanded as globs.
set -f

die() {
    printf '::error::%s\n' "$1" >&2
    exit 1
}

name() {
    local image=${IMAGE:-}
    if [[ -z $image ]]; then
        [[ -n ${GITHUB_REPOSITORY:-} ]] || die 'image is empty and GITHUB_REPOSITORY is not set'
        image=ghcr.io/$GITHUB_REPOSITORY
    fi
    # Registries take lowercase repository names only; GitHub owners may have capitals.
    image=$(tr '[:upper:]' '[:lower:]' <<<"$image")
    if [[ $image == *@* || ${image##*/} == *:* ]]; then
        die "image names a repository, without a tag or digest: $image"
    fi
    # As docker reads it: a first part with a dot or a port, or localhost, is the registry.
    local first=${image%%/*} registry=docker.io
    if [[ $image == */* && ($first == *.* || $first == *:* || $first == localhost) ]]; then
        registry=$first
    fi
    printf 'repository=%s\nregistry=%s\n' "$image" "$registry"
}

read_names() {
    IFS=$' \t\n,' read -r -d '' -a jobs <<<"${JOBS:-}" || true
    IFS=$' \t\n,' read -r -d '' -a services <<<"${SERVICES:-}" || true
    [[ ${#jobs[@]} -gt 0 || ${#services[@]} -gt 0 ]] || die 'name a Service or a Job to deploy (services, jobs)'
    [[ -n ${OUP_API_KEY:-} ]] || die 'api-key is empty: an Account token (oup token create) or an API key, from a secret'
    [[ -n ${OUP_PROJECT:-} ]] || die 'project is empty: the name or id of the Project to deploy to'
    if [[ -n ${PULL_USERNAME:-} && -z ${PULL_PASSWORD:-} ]] || [[ -z ${PULL_USERNAME:-} && -n ${PULL_PASSWORD:-} ]]; then
        die 'pull-username and pull-password go together'
    fi
}

check() {
    read_names
    local missing=0 name
    for name in ${jobs[@]+"${jobs[@]}"}; do
        oup job show "$name" >/dev/null || {
            printf '::error::oup job show %s failed (its message is above): the action deploys Jobs that exist; create it once with oup job deploy\n' "$name" >&2
            missing=1
        }
    done
    for name in ${services[@]+"${services[@]}"}; do
        oup service show "$name" >/dev/null || {
            printf '::error::oup service show %s failed (its message is above): the action deploys Services that exist; create it once with oup service deploy\n' "$name" >&2
            missing=1
        }
    done
    return "$missing"
}

deploy_one() {
    local kind=$1 name=$2
    local -a args=("$kind" deploy "$name" --image "$IMAGE_REF")
    [[ ${WAIT:-true} != false ]] || args+=(--no-wait)
    if [[ -n ${PULL_USERNAME:-} ]]; then
        printf %s "$PULL_PASSWORD" | oup "${args[@]}" --registry-user "$PULL_USERNAME" --registry-password-stdin
    else
        oup "${args[@]}" </dev/null
    fi
}

deploy() {
    read_names
    [[ ${IMAGE_REF:-} == *@sha256:* ]] || die "no image pinned by digest to deploy: ${IMAGE_REF:-}"
    local name
    for name in ${jobs[@]+"${jobs[@]}"}; do
        deploy_one job "$name"
    done
    for name in ${services[@]+"${services[@]}"}; do
        deploy_one service "$name"
    done
}

# An empty OUP_API_URL (the input left out) means oup's default.
[[ -n ${OUP_API_URL:-} ]] || unset OUP_API_URL

case "${1:-}" in
    name) name ;;
    check) check ;;
    deploy) deploy ;;
    *) die 'usage: deploy.sh name|check|deploy' ;;
esac
