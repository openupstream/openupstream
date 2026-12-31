#!/usr/bin/env bash
# SSH with a key only, on every node: SSH is open to the internet
# (firewall.sh). Runs on the node as root, over a connection that a key
# opened (setup-nodes.sh uses BatchMode, which never asks for a password),
# so it cannot shut out who runs it. Idempotent.
#
# sshd takes the first value it reads for a setting, and Ubuntu's config
# includes this folder first, in lexical order: 00- comes before
# cloud-init's 50-, which on some providers' images allows passwords.
set -euo pipefail

FILE=${SSHD_FILE:-/etc/ssh/sshd_config.d/00-openupstream.conf}

printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n' >"$FILE"
sshd -t
# An image whose sshd_config does not include the folder, or sets it before.
# Read whole first: `sshd -T | grep -q` fails under pipefail once grep has
# its match and closes the pipe.
settings=$(sshd -T)
for setting in "passwordauthentication no" "kbdinteractiveauthentication no"; do
  grep -qx "$setting" <<<"$settings" ||
    { echo "sshd still allows passwords: another setting in /etc/ssh/sshd_config comes before $FILE" >&2; exit 1; }
done
systemctl reload ssh 2>/dev/null || systemctl reload sshd
