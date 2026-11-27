# CI Runner Console

A web UI for managing self-hosted GitHub Actions runner **instances** on a single
dedicated CI VM: see them, start/stop/restart them, add more, and delete them
cleanly from both sides. Gated behind Authentik SSO.

Runs as a small Node service behind a reverse proxy or tunnel, either as a
systemd unit or as a container.

## What it talks to

Exactly two things:

1. **The GitHub API** — list registrations, mint registration/removal tokens, delete runners.
2. **The runner VM over SSH** — create/start/stop/remove instances and their systemd units.

No hypervisor, no NAS. Adding a runner provisions another instance *inside* the
existing VM; it never creates a virtual machine. If the VM runs out of capacity, a
human adds a second one by hand.

## Runner instances, not runner machines

Each instance the console creates is its own directory (`/opt/runners/<name>`),
its own registration, its own `crcjob_*` service account and its own systemd unit
(`ci-runner-<name>.service`; read its log with `journalctl -u ci-runner-<name>.service`).
Each runs one job at a time, so N instances means N concurrent jobs. A runner that
predates the console, such as `/opt/actions-runner` with an `actions.runner.*.service`
unit, is shown read-only.

Console-created runners have no access to the host Docker daemon, so container
jobs, service containers and Docker-based actions do not work on them. Instances
still share the VM's kernel, network and shared directories such as `/tmp`, so
**they are not isolated from one another**. The security boundary is the VM, and
adding instances does not change it. That is acceptable here — one org's private
repos, no public or fork workloads — but it should not be described as isolation.

The console never copies a `.credentials` file between instances. Every instance
runs `config.sh` fresh against its own short-lived registration token, because two
runners sharing one registration fight over jobs and corrupt each other's state.

## Security model

**The SSH key is the crown jewel**, so it is deliberately not a general-purpose key.

The console uses the dedicated `crc-control` SSH account. Its only managed
authorized key is root-owned and restricted to the forced command. The helper
accepts a bounded JSON argument list, enforces the configured GitHub target and
runner group, and owns the systemd units and registration IDs. Each new runner
executes under its own service account, outside the control account and without
passwordless sudo or access to the host Docker socket. Use only trusted private
workloads and enforce network isolation at the VM boundary.

- Short-lived tokens cross SSH on stdin and are supplied to the runner through
  its supported input environment variable under the dedicated job account.
- **The host key is pinned.** The runner VM sits on a flat LAN the control plane
  does not own, so trust-on-first-use is not good enough.
- **Proxy identity headers are stripped on every request** (`X-Forwarded-User`,
  `X-authentik-*`, `X-Remote-User`, …) before any handler runs, and logged when
  seen. The app authenticates users itself over OIDC. This matters because it also
  listens on a LAN port that does not pass through the proxy.
- **Privileged mutations require a durable audit intent** against the acting SSO
  identity. The JSONL log records outcomes, with a journal fallback if writing the outcome fails.
- **The control plane does not run on the runner VM**, and nothing on the runner VM
  can reach it. Do not assume the network enforces this for you: unless you have
  an egress policy on the runner VM, a job can reach anything the VM can, so keep
  the isolation in the application and deployment layers where you control it.
- The service runs as an unprivileged user under a tightly confined systemd unit
  with no capabilities.

## Reconciliation

A runner exists in two places that can disagree, so every name seen on either side
gets a row and the row names the disagreement:

| State | Meaning |
|---|---|
| `online` | Registered, service running, GitHub sees it connected |
| `busy` | Online and executing a job |
| `stopped` | Service is not running. systemd is authoritative here, so a deliberate stop never flashes up as a fault while GitHub catches up |
| `disconnected` | Service **is** running locally but GitHub does not see it — the genuinely surprising case |
| `no-service` | Registered with GitHub but no systemd unit, so it will not survive a reboot |
| `orphan-github` | External GitHub registration with no matching managed ID |
| `orphan-local` | Registered instance on the VM that GitHub has no record of |
| `unregistered` | An instance directory that was never registered |
| `unknown` | GitHub state or registration ownership cannot be confirmed |
| `failed` | systemd reports a failed service |

Only VM-owned runner IDs can be changed. Existing instances without a trusted
ownership record and external GitHub registrations are shown read-only. The
console checks the latest available job state before lifecycle operations, and
blocks changes when GitHub is unavailable or reports a busy runner.

## Configuration

All configuration is environment variables; see `.env.example`. In production they
live in `/etc/ci-runner-console.env` (root-owned, `0600`) and are injected by
systemd. Any secret may instead be supplied as `<NAME>_FILE` pointing at a file,
which keeps it out of the process environment.

Nothing sensitive is in this repository.

## Deploying

```bash
deploy/deploy.sh <host>
```

The deploy script requires a clean checkout, Node.js 22 or later on the
control-plane host, and noninteractive deployment sudo. It stages a full
release under `/opt/ci-runner-console/releases`, switches the `current` link,
checks the running commit through `/healthz`, and restores the previous release
if readiness fails. A release that fails is removed again. After a successful
deploy only the new release and the one it replaced are kept; deploy an older
commit to go further back.

To run it as a container instead, keep the audit log on a volume: it lives in
`/var/lib/ci-runner-console` inside the container, and without a mount it is lost
whenever the container is recreated, for example on every upgrade. The SSH key must
be readable by the container's `node` user (uid 1000).

```bash
docker build --build-arg BUILD_ID=$(git rev-parse HEAD) -t ci-runner-console .
docker run -d --name ci-runner-console --restart unless-stopped -p 8080:8080 \
  --env-file /etc/ci-runner-console.env \
  -v /etc/ci-runner-console/ssh-key:/etc/ci-runner-console/ssh-key:ro \
  -v ci-runner-console-audit:/var/lib/ci-runner-console \
  ci-runner-console
```

On the runner VM, copy the three files under `vm/` to a private directory
and run the installer with sudo. Feed it the console's public SSH key. On a
minimal image, first install the GitHub runner's own dependencies (its
`bin/installdependencies.sh`); the installer warns if the ICU library is missing.

```bash
sudo REGISTRATION_URL=https://github.com/OWNER/REPO MAX_RUNNERS=3   bash ./install-vm.sh < console.pub
```

Match `REGISTRATION_URL` and optional `RUNNER_GROUP` to the console's GitHub
scope. Keep the VM's existing cap during an upgrade. Set
`RUNNER_VM_USER=crc-control` on the control plane after installing the new
helper. Check that any earlier runner account has no broad sudo, SSH admin key,
or Docker access before trusting the VM as isolated. Existing runners stay
visible as read-only. Drain and replace each legacy registration in a
maintenance window if the console needs to manage it.

To configure Authentik, set `AUTHENTIK_URL`, `AUTHENTIK_PUBLIC_URL`, `AUTHENTIK_TOKEN`, and the exact
`REDIRECT_URI`, then run `python3 deploy/authentik-setup.py`. For a deployment
using an internal CA, set `CA_BUNDLE` to the PEM trust bundle. `CA_BUNDLE` only
reaches the Python scripts: the console server uses Node.js's trust store, so also
set `NODE_EXTRA_CA_CERTS` in its environment file to a PEM file of that CA, readable
by the service user and outside `/home` (for the container, pass it with `-e` and
mount the file).

## Verification and recovery

Run `npm test`, `npm run typecheck` and `npm run build` locally. Use
`deploy/e2e-check.py` against a disposable deployment with room for two more
runners (a temporary runner, and a free slot so the duplicate-name check is reached), using `AUTHENTIK_URL`, `AUTHENTIK_TOKEN`, `APP_URL` and an
optional `CA_BUNDLE`; set `EXPECTED_REGISTRATION_URL` to the VM's `REGISTRATION_URL`
to also check the console's GitHub target. It creates a unique test user and runner. The optional
`REBOOT_TEST=1` also requires an explicit `REBOOT_SSH_HOST` with a trusted host
key. `deploy/screenshot.py` uses a temporary login and the existing inventory.

Back up the control-plane environment and SSH key using encrypted off-host
storage and ship the audit log off-host. If restoring the console, reinstall
the previous release and environment, then check the runner VM trust and
authenticated Settings checks. If rebuilding the VM, verify GitHub registrations
and their ownership before removing stale registrations. Rotate lost credentials
and reproduce the same target and group in the new VM configuration.

## The concurrency cap

Enforced in two independent places: `RUNNER_CAP` in the app (which is what the UI
reasons about) and `MAX_RUNNERS` in `/etc/ci-runner-ctl.conf` on the VM. Keep them
in step; the lower value is used. There is no separate console-side maximum. The default is 3. Size the cap using observed
workload CPU, memory, and disk usage on the actual VM.

## GitHub credentials

The credential layer is an interface with one method, so swapping the PAT for a
GitHub App (installation tokens, auto-refreshed, not tied to a person) is a new
class in `src/github/credentials.ts` rather than a change to every call site.
Similarly `RunnerRegistry` has repo- and org-scoped implementations, so moving from
repo runners to org runners is a config change once the org permission exists.

**Prefer a fine-grained PAT** scoped to the single target with only
_Self-hosted runners: read & write_ (org) or _Administration: read & write_ (repo),
with an expiry set. A classic PAT's `admin:org` is full org control and far more
than this needs.
