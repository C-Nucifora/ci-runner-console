#!/bin/bash
# Run as root on the runner VM. Reads the control-plane public key on stdin.
set -euo pipefail
umask 077

RUNNER_VERSION=${RUNNER_VERSION:-2.336.0}
RUNNER_SHA256=${RUNNER_SHA256:-04cf0be1aff4c3ec3554466c39124ca250e3effd8873bb7e8d68535aa9505d5d}
# Preserve the installed cap unless the administrator supplies a new value.
if [[ -z ${MAX_RUNNERS:-} && -f /etc/ci-runner-ctl.conf ]]; then
  MAX_RUNNERS=$(sed -nE 's/^MAX_RUNNERS=([1-9][0-9]*)$/\1/p' /etc/ci-runner-ctl.conf)
  [[ -n $MAX_RUNNERS ]] || { echo "Set MAX_RUNNERS to the existing VM cap." >&2; exit 1; }
fi
MAX_RUNNERS=${MAX_RUNNERS:-3}
REGISTRATION_URL=${REGISTRATION_URL:?set the exact GitHub repo or organization registration URL}
RUNNER_GROUP=${RUNNER_GROUP:-}
control_user=crc-control
control_home=/var/lib/ci-runner-control
base=$(dirname "$(realpath "$0")")

[[ $EUID == 0 ]] || { echo "Run this installer as root." >&2; exit 1; }
[[ $REGISTRATION_URL =~ ^https://github\.com/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)?$ ]] ||
  { echo "REGISTRATION_URL must be https://github.com/OWNER or https://github.com/OWNER/REPO, with no trailing slash." >&2; exit 1; }
[[ $RUNNER_VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $RUNNER_SHA256 =~ ^[0-9a-f]{64}$ ]] ||
  { echo "RUNNER_VERSION must look like 2.336.0 and RUNNER_SHA256 must be 64 lower-case hex digits." >&2; exit 1; }
[[ $MAX_RUNNERS =~ ^[1-9][0-9]*$ ]] || { echo "MAX_RUNNERS must be a whole number of at least 1." >&2; exit 1; }
[[ -z $RUNNER_GROUP || $RUNNER_GROUP =~ ^[A-Za-z0-9._\ -]{1,64}$ ]] ||
  { echo "RUNNER_GROUP may use letters, digits, dot, dash, underscore and space, at most 64 characters." >&2; exit 1; }
# A key file's last line may lack its newline, which makes read report end of input.
read -r key_type key_blob _ || [[ -n ${key_type:-} ]] || key_type=''
[[ ($key_type == ssh-* || $key_type == ecdsa-*) && ${key_blob:-} =~ ^[A-Za-z0-9+/]+={0,2}$ ]] ||
  { echo "stdin must be the console's SSH public key: one line, as in its .pub file." >&2; exit 1; }
key="$key_type $key_blob"

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
printf '%s\n' "$key" > "$stage/public-key"
ssh-keygen -l -f "$stage/public-key" >/dev/null
install -d -o root -g root -m 0755 /opt/runners /opt/runner-dist
install -d -o root -g root -m 0700 /var/lib/ci-runner-ctl
dist=/opt/runner-dist/actions-runner-linux-x64-$RUNNER_VERSION.tar.gz
if ! printf '%s  %s\n' "$RUNNER_SHA256" "$dist" | sha256sum -c --status; then
  curl -fsSL -o "$stage/runner.tar.gz" \
    "https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/actions-runner-linux-x64-$RUNNER_VERSION.tar.gz"
  printf '%s  %s\n' "$RUNNER_SHA256" "$stage/runner.tar.gz" | sha256sum -c -
  install -o root -g root -m 0644 "$stage/runner.tar.gz" "$dist"
fi

getent passwd "$control_user" >/dev/null || useradd --system --no-create-home \
  --home-dir "$control_home" --shell /bin/bash "$control_user"
[[ $(getent passwd "$control_user" | cut -d: -f6) == "$control_home" ]]
install -d -o root -g root -m 0755 "$control_home" "$control_home/.ssh"
printf 'restrict,command="/usr/local/sbin/ci-runner-ctl-ssh" %s\n' "$key" > "$stage/authorized_keys"
install -o root -g root -m 0644 "$stage/authorized_keys" "$control_home/.ssh/authorized_keys"

printf 'MAX_RUNNERS=%q\nRUNNER_VERSION=%q\nREGISTRATION_URL=%q\nRUNNER_GROUP=%q\n' \
  "$MAX_RUNNERS" "$RUNNER_VERSION" "$REGISTRATION_URL" "$RUNNER_GROUP" > "$stage/config"
printf '%s ALL=(root) NOPASSWD: /usr/local/sbin/ci-runner-ctl\n' "$control_user" > "$stage/sudoers"
visudo -cf "$stage/sudoers"
# Replace the old grant before publishing the new privileged helper.
install -o root -g root -m 0440 "$stage/sudoers" /etc/sudoers.d/ci-runner-ctl
install -o root -g root -m 0600 "$stage/config" /etc/ci-runner-ctl.conf
install -o root -g root -m 0755 "$base/ci-runner-ctl" /usr/local/sbin/ci-runner-ctl
install -o root -g root -m 0755 "$base/ci-runner-ctl-ssh" /usr/local/sbin/ci-runner-ctl-ssh
/usr/local/sbin/ci-runner-ctl headroom

# The runner needs ICU, which minimal images lack; without it config.sh fails and no
# runner can be created. Installing distribution packages is left to the administrator.
if command -v ldconfig >/dev/null && [[ $(ldconfig -p 2>/dev/null) != *libicuuc.so* ]]; then
  echo "Warning: this VM has no ICU library (libicu), which the GitHub runner needs, so creating runners will fail." >&2
  echo "Install the runner's dependencies first, for example with bin/installdependencies.sh from $dist, run as root." >&2
fi
