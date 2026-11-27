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
dropin=$unit.d/zz-ci-runner-console-release.conf
[[ -f $envfile ]] || { echo "Missing $envfile" >&2; exit 1; }
for tool in curl python3 flock systemd-run; do
  command -v "$tool" >/dev/null || { echo "The host is missing a required tool: $tool" >&2; exit 1; }
done
runtime=$(systemctl show ci-runner-console.service -p ExecStart --value | sed -nE 's/^\{ path=([^ ;]+) ;.*/\1/p')
runtime=${runtime:-/usr/bin/node}
[[ $runtime =~ ^/[A-Za-z0-9._/-]+/node$ && -x $runtime ]] ||
  { echo "Could not determine the console's Node.js executable" >&2; exit 1; }
"$runtime" -e 'if (Number(process.versions.node.split(".")[0]) < 22) process.exit(1)' ||
  { echo "Node.js 22+ is required for the console runtime" >&2; exit 1; }
export PATH="$(dirname "$runtime"):$PATH"
# npm often lives only beside the console's Node, so it is looked for on this PATH.
command -v npm >/dev/null || { echo "npm was found neither beside $runtime nor on PATH" >&2; exit 1; }
exec 9>/run/lock/ci-runner-console-deploy
flock 9
chown root:root "$envfile"
chmod 0600 "$envfile"
origin=$(systemd-run --quiet --wait --pipe -p "EnvironmentFile=$envfile" "$runtime" -e '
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
# A release that never becomes current is removed again, however the deploy stops.
released=false
trap '[[ $released == true ]] || rm -rf -- "$release"' EXIT
cp -r -- "$staged/dist" "$staged/web" "$staged/package.json" "$staged/package-lock.json" "$release/"
(cd "$release" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
# The service must read every file, whatever umask the build, the copy and npm ran
# under. Root stays the owner, so the service cannot change its own code.
chgrp -R ciconsole "$release"
chmod -R g+rX,o-rwx "$release"

previous=$(readlink "$app/current" || true)
backup=$(mktemp -d "$app/.rollback.XXXXXXXX")
if [[ -f $unit ]]; then cp "$unit" "$backup/unit"; fi
if [[ -f $dropin ]]; then cp "$dropin" "$backup/dropin"; fi
activating=false
rollback() {
  if [[ $activating == true ]]; then
    if [[ -n $previous ]]; then
      ln -s "$previous" "$backup/previous"
      mv -Tf "$backup/previous" "$app/current"
    else
      rm -f "$app/current"
    fi
    if [[ -f $backup/dropin ]]; then
      install -m 0644 "$backup/dropin" "$dropin"
    else
      rm -f "$dropin"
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
  [[ $released == true ]] || rm -rf -- "$release"
}
trap rollback EXIT
ln -s "$release" "$backup/current"
activating=true
mv -Tf "$backup/current" "$app/current"
install -o root -g root -m 0644 "$staged/deploy/ci-runner-console.service" "$unit"
install -d -m 0755 "$unit.d"
printf '[Service]\nExecStart=\nExecStart=%s %s/current/dist/index.js\n' "$runtime" "$app" > "$backup/next-dropin"
install -o root -g root -m 0644 "$backup/next-dropin" "$dropin"
systemctl daemon-reload
effective=$(systemctl show ci-runner-console.service -p ExecStart --value)
[[ $effective == *"argv[]=$runtime $app/current/dist/index.js ;"* ]] ||
  { echo "Another systemd override prevents the new release from starting" >&2; exit 1; }
systemctl restart ci-runner-console.service
healthy=false
for attempt in {1..20}; do
  if response=$(curl -fs --max-time 2 "$origin/healthz") &&
    python3 -c 'import json,sys; sys.exit(json.load(sys.stdin).get("buildId") != sys.argv[1])' "$build" <<< "$response"; then
    healthy=true
    break
  fi
  sleep 1
done
[[ $healthy == true ]] || { echo "Release failed readiness. Restoring previous release." >&2; exit 1; }
systemctl enable ci-runner-console.service
activating=false
released=true
# Keep the new release and the one it replaced, for a quick manual rollback. Older
# and failed releases are removed; any older commit can be deployed again.
for old in "$app"/releases/*; do
  [[ -d $old && ! -L $old && ${old##*/} =~ ^[0-9a-f]{40,64}\.[A-Za-z0-9]{8}$ ]] || continue
  [[ $old -ef $app/current || ( -n $previous && $old -ef $previous ) ]] && continue
  rm -rf -- "$old" || echo "Could not remove the old release $old" >&2
done
echo "Deployed $build"
REMOTE
