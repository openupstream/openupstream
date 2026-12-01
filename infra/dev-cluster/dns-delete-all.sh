#!/usr/bin/env bash
# Deletes every DNS record the install created: those of ingress.sh
# (PLATFORM_DOMAIN) and garage.sh (CUSTOMER_DOMAIN). The down.sh of
# ../dev-cluster-hetzner and ../dev-cluster-incus run it before deleting
# the VMs; it never fails, so the VMs go anyway.
#
#   KUBECONFIG=.state/kubeconfig ../dev-cluster/dns-delete-all.sh
#
# Does nothing without the bunny.net API key.
set -uo pipefail

cd "$(dirname "$0")"
[[ -f ${BUNNY_API_KEY_FILE:-$HOME/.config/openupstream/bunny-api-key} ]] || exit 0

DNS_DOMAIN=${PLATFORM_DOMAIN:-dev.openupstream.com} ./dns.sh --delete ||
  echo "could not remove the DNS records; remove them in bunny.net" >&2
DNS_DOMAIN=${CUSTOMER_DOMAIN:-dev.openupstream.app} DNS_NAMES='* *.s3' ./dns.sh --delete ||
  echo "could not remove the S3 records; remove them in bunny.net" >&2
# A cluster installed before decision 214 had the waitlist at a host of its
# own; name it in WAITLIST_DOMAIN to remove its record too.
if [[ -n ${WAITLIST_DOMAIN:-} ]]; then
  DNS_DOMAIN=$WAITLIST_DOMAIN DNS_NAMES=@ ./dns.sh --delete ||
    echo "could not remove the waitlist's DNS record; remove it in bunny.net" >&2
fi
exit 0
