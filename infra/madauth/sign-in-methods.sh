#!/usr/bin/env bash
# Switches on the console's sign-in methods in madAuth (ARCHITECTURE.md,
# decision 219). Once per installation, after platform.sh, and again when
# the methods change or a provider is added:
#
#   ./sign-in-methods.sh https://console.openupstream.com
#
# The methods are a setting in madAuth's database, not in its environment, so
# platform.sh cannot set them. This script sets them:
#
# - e-mail & password and the e-mail link, each followed by a second factor
#   that everyone must have (`required`): a passkey or the authenticator app;
# - passkeys, which sign in on their own and need no second factor;
# - the authenticator app, as a second factor only;
# - Google and GitHub once an admin added them as providers (madAuth's admin
#   dialog, "Sign-in providers" in the dashboard), and every other provider
#   that is on, each with a required second factor.
#
# Reads a bearer token from standard input (asked here when it is a
# terminal, never on the command line): an admin's API key with the scopes
# madauth:settings:read and madauth:settings:write, or, before the first
# admin exists, madAuth's setup token from its log.
#
# Needs: curl, jq. CURL_OPTIONS, e.g. -k for a dev cluster's staging
# certificate.
set -euo pipefail

ISSUER=${1:?usage: sign-in-methods.sh <madAuth issuer, e.g. https://console.openupstream.com>}
ISSUER=${ISSUER%/}
read -r -s -p 'admin API key (madauth:settings:read and :write): ' TOKEN || true
[[ -t 0 ]] && echo
[[ -n $TOKEN ]] || { echo 'no API key given' >&2; exit 1; }

call() { # path, JSON body
  curl -fsS ${CURL_OPTIONS:-} -X POST -H "Origin: $ISSUER" -H 'content-type: application/json' \
    -H @<(printf 'Authorization: Bearer %s\n' "$TOKEN") "$ISSUER$1" --data @- <<<"$2"
}

current=$(call /auth/admin/settings/get '{}') || { echo "could not read madAuth's settings: is the key an admin's, with madauth:settings:read?" >&2; exit 1; }

# The policy of decision 219, from what the server is configured for.
methods=$(jq -c '
  .methods as $m
  | if ($m["email-link"].configured | not) then
      error("madAuth cannot send the e-mail link: run platform.sh first, which subscribes the sidecar to email.send_signin_link")
    else . end
  | { allowAsSignInMethod: true, secondFactor: "required" } as $required
  | ($m | to_entries | map(
      select(.value.configured and (.key | IN("password", "email-link", "passkey", "authenticator", "sms") | not)
        and (.value.enabled or (.key | IN("google", "github"))))
      | { key, value: $required }) | from_entries) as $providers
  | $providers + {
      password: $required,
      "email-link": $required,
      passkey: { allowAsSignInMethod: true, secondFactor: "none" },
      authenticator: { allowAsSignInMethod: false, secondFactor: "none" }
    }
    + (if $m.sms.enabled then { sms: { allowAsSignInMethod: false, secondFactor: "none" } } else {} end)
' <<<"$current" 2>&1) || { echo "${methods#jq: error (at <stdin>:*): }" >&2; exit 1; }

call /auth/admin/settings/set "$(jq -cn --argjson methods "$methods" '{methods: $methods}')" >/dev/null ||
  { echo "madAuth refused the settings: is the key an admin's, with madauth:settings:write?" >&2; exit 1; }

# What the sign-in dialog now offers.
curl -fsS ${CURL_OPTIONS:-} "$ISSUER/auth/config" | jq -r '
  "on: " + ([to_entries[] | select(.value != null and .value != false and (.key | IN("email", "providers") | not)) | .key] | join(", ")),
  "providers: " + ([.providers[]? | .id // .] | join(", ") | if . == "" then "none" else . end)'
