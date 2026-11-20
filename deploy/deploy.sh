#!/usr/bin/env bash
# Build the checked-out commit and activate it on the control-plane host.
set -euo pipefail

host=${1:?usage: deploy/deploy.sh <ssh-host>}
cd "$(dirname "$0")/.."
[[ -z $(git status --porcelain) ]] || { echo "Deploy requires a clean checkout." >&2; exit 1; }
build=$(git rev-parse HEAD)
remote_stage=$(ssh -o BatchMode=yes "$host" 'sudo -n true && mktemp -d /tmp/crc-release.XXXXXXXX')
[[ $remote_stage =~ ^/tmp/crc-release\.[a-zA-Z0-9]+$ ]]
cleanup() { ssh -o BatchMode=yes "$host" "rm -rf -- $remote_stage" || true; }
trap cleanup EXIT

BUILD_ID=$build npm run build
printf '%s\n' "$build" > dist/BUILD_ID
tar -czf - dist web/dist package.json package-lock.json deploy/ci-runner-console.service |
  ssh -o BatchMode=yes "$host" "tar -xzf - -C $remote_stage"

ssh -o BatchMode=yes "$host" "sudo -n bash -s -- $remote_stage $build" <<'REMOTE'
set -euo pipefail
staged=$1 build=$2
app=/opt/ci-runner-console
envfile=/etc/ci-runner-console.env
unit=/etc/systemd/system/ci-runner-console.service
[[ -f $envfile ]] || { echo "Missing $envfile" >&2; exit 1; }
for tool in npm curl python3 flock systemd-run; do command -v "$tool" >/dev/null; done
/usr/bin/node -e 'const [major, minor] = process.versions.node.split(".").map(Number);
  if (!(major === 20 && minor >= 19 || major >= 22)) process.exit(1)' ||
  { echo "/usr/bin/node must be Node.js 20.19 or 22+" >&2; exit 1; }
exec 9>/run/lock/ci-runner-console-deploy
flock 9
chown root:root "$envfile"
chmod 0600 "$envfile"
origin=$(systemd-run --quiet --wait --pipe -p "EnvironmentFile=$envfile" /usr/bin/node -e '
  let host = process.env.HOST || "0.0.0.0";
  if (host === "0.0.0.0") host = "127.0.0.1";
  if (host === "::") host = "::1";
  if (host.includes(":")) host = "[" + host + "]";
  const url = new URL("http://" + host + ":" + (process.env.PORT || "8080"));
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) process.exit(1);
  console.log(url.origin);
')
id -u ciconsole >/dev/null 2>&1 ||
  useradd --system --home-dir "$app" --shell /usr/sbin/nologin ciconsole
install -d -o root -g ciconsole -m 0750 "$app" /etc/ci-runner-console
install -d -o root -g ciconsole -m 0750 "$app/releases"
install -d -o ciconsole -g ciconsole -m 0700 /var/lib/ci-runner-console
release=$(mktemp -d "$app/releases/$build.XXXXXXXX")
cp -r -- "$staged/dist" "$staged/web" "$staged/package.json" "$staged/package-lock.json" "$release/"
(cd "$release" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
chgrp ciconsole "$release"
chmod 0750 "$release"

previous=$(readlink "$app/current" || true)
backup=$(mktemp -d "$app/.rollback.XXXXXXXX")
if [[ -f $unit ]]; then cp "$unit" "$backup/unit"; fi
activating=false
rollback() {
  if [[ $activating == true ]]; then
    if [[ -n $previous ]]; then
      ln -s "$previous" "$backup/previous"
      mv -Tf "$backup/previous" "$app/current"
    else
      rm -f "$app/current"
    fi
    if [[ -f $backup/unit ]]; then
      install -m 0644 "$backup/unit" "$unit"
      systemctl daemon-reload && systemctl restart ci-runner-console.service
    else
      systemctl disable --now ci-runner-console.service || true
      rm -f "$unit"
      systemctl daemon-reload
    fi
  fi
  rm -rf "$backup"
}
trap rollback EXIT
ln -s "$release" "$backup/current"
activating=true
mv -Tf "$backup/current" "$app/current"
install -o root -g root -m 0644 "$staged/deploy/ci-runner-console.service" "$unit"
systemctl daemon-reload
systemctl restart ci-runner-console.service
healthy=false
for attempt in {1..20}; do
  if curl -fsS --max-time 2 "$origin/healthz" |
    python3 -c 'import json,sys; sys.exit(json.load(sys.stdin).get("buildId") != sys.argv[1])' "$build"; then
    healthy=true
    break
  fi
  sleep 1
done
[[ $healthy == true ]] || { echo "Release failed readiness. Restoring previous release." >&2; exit 1; }
systemctl enable ci-runner-console.service
activating=false
echo "Deployed $build"
REMOTE
