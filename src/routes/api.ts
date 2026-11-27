import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AuditLog, AuditUnavailableError, audited, recordRefusal, type AuditContext } from '../audit.js';
import type { Identity, SessionStore } from '../auth/session.js';
import { LABEL, type Config } from '../config.js';
import type { GitHubCredential } from '../github/credentials.js';
import { GitHubApiError, type RunnerRegistry } from '../github/registry.js';
import { hostKeyFingerprint, runHealthChecks } from '../health.js';
import { buildInventory, type RunnerView } from '../reconcile.js';
import type { RunnerVmControl } from '../vm/ctl.js';
import { VmError } from '../vm/ssh.js';
import { SESSION_COOKIE } from './auth.js';

/** Mirrors the case statement in vm/ci-runner-ctl-ssh. Shown in Settings. */
const ALLOWLIST = [
  'list',
  'headroom',
  'status',
  'logs',
  'start',
  'stop',
  'restart',
  'create',
  'remove',
];

/** Mirrors the validation the runner VM applies, so bad input fails here with a clear message. */
const RUNNER_NAME = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

const createRunnerBody = z.object({
  name: z
    .string()
    .trim()
    .regex(
      RUNNER_NAME,
      'Use 1-63 characters: letters, digits, dot, dash or underscore, starting with a letter or digit.',
    ),
  labels: z.array(z.string().trim().regex(LABEL, 'Labels must start with a letter or digit, and may use letters, digits, dot, dash and underscore.')).max(20).default([]),
});

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

export function registerApiRoutes(
  app: FastifyInstance,
  deps: {
    config: Config;
    sessions: SessionStore;
    registry: RunnerRegistry;
    credential: GitHubCredential;
    control: RunnerVmControl;
    audit: AuditLog;
  },
) {
  const { config, sessions, registry, credential, control, audit } = deps;
  // Browsers send the serialised origin: lower-case scheme and host, no default port.
  const publicOrigin = new URL(config.publicBaseUrl).origin;

  function requireIdentity(req: FastifyRequest): Identity {
    const identity = sessions.get(req.cookies[SESSION_COOKIE]);
    if (!identity) throw new HttpError(401, 'Not signed in');
    return identity;
  }

  /**
   * Same-origin check for state-changing requests. The session cookie is SameSite=Lax,
   * which already blocks cross-site form POSTs, but Lax is a browser behaviour rather
   * than something this server can verify, so the origin is checked explicitly too.
   */
  function requireSameOrigin(req: FastifyRequest): void {
    const origin = req.headers.origin;
    if (!origin) return; // same-origin fetches from some clients omit it entirely
    if (origin !== publicOrigin) {
      throw new HttpError(403, 'Cross-origin request refused');
    }
  }

  /**
   * Runs one mutation at a time. The caller is authenticated and origin-checked
   * before the lock, so a stranger is never told an operation is in progress.
   */
  let mutationInProgress = false;
  async function mutate<T>(req: FastifyRequest, operation: (identity: Identity) => Promise<T>) {
    const identity = requireIdentity(req);
    requireSameOrigin(req);
    if (mutationInProgress) throw new HttpError(409, 'Another runner operation is in progress. Refresh before retrying.');
    mutationInProgress = true;
    try {
      return await operation(identity);
    } finally {
      mutationInProgress = false;
    }
  }

  function verifiedRunner(views: RunnerView[], name: string): RunnerView {
    const view = findRunner(views, name);
    if (view.state === 'unknown') throw new HttpError(503, 'Runner ownership or GitHub state is unavailable.');
    if (view.github?.busy) throw new HttpError(409, 'This runner is executing a job.');
    return view;
  }

  /**
   * Runs the checks that decide whether a privileged operation may start. A refusal
   * is recorded against the caller; an operation that starts is recorded by `audited`.
   */
  async function eligible<T>(attempt: AuditContext, checks: () => T): Promise<T> {
    try {
      return checks();
    } catch (err) {
      if (err instanceof HttpError) await recordRefusal(audit, attempt, err);
      throw err;
    }
  }

  async function inventory() {
    return buildInventory(registry, control, {
      cap: config.runners.cap,
      protectedNames: config.runners.protectedNames,
    });
  }

  function findRunner(views: RunnerView[], name: string): RunnerView {
    const view = views.find((v) => v.name === name);
    if (!view) throw new HttpError(404, `No runner named ${name}`);
    if (view.protectedRunner) {
      throw new HttpError(
        403,
        `${name} is marked as protected and cannot be changed from this console.`,
      );
    }
    return view;
  }

  app.get('/api/me', async (req) => {
    const identity = requireIdentity(req);
    return {
      user: {
        username: identity.username,
        email: identity.email,
        name: identity.name,
        groups: identity.groups,
      },
      target: registry.describe(),
      cap: config.runners.cap,
      defaultLabels: config.runners.defaultLabels,
      pollIntervalMs: config.pollIntervalMs,
    };
  });

  app.get('/api/inventory', async (req) => {
    requireIdentity(req);
    return inventory();
  });

  app.get('/api/audit', async (req) => {
    requireIdentity(req);
    const { limit } = req.query as { limit?: string };
    const parsed = Number.parseInt(limit ?? '100', 10);
    return { entries: await audit.tail(Number.isFinite(parsed) ? Math.max(1, Math.min(parsed, 500)) : 100) };
  });

  app.get('/api/health', async (req) => {
    requireIdentity(req);
    return { checks: await runHealthChecks({ config, credential, registry, control, log: req.log }) };
  });

  /**
   * Effective configuration, for operators to confirm what the running process
   * actually believes. Every row names the variable that sets it, because the
   * answer to "why is it doing that" is almost always an environment value.
   * Secrets are never included — only their shape.
   */
  app.get('/api/settings', async (req) => {
    requireIdentity(req);

    // The VM enforces its own cap independently of the app's. If they disagree the
    // stricter one silently wins, which is confusing, so surface it.
    let vmCap: number | null = null;
    try {
      vmCap = (await control.headroom()).cap;
    } catch {
      vmCap = null;
    }

    return {
      groups: [
        {
          title: 'GitHub target',
          description: 'Where runners are registered, and what this console signs in as.',
          rows: [
            { label: 'Scope', value: config.github.scope, env: 'GITHUB_SCOPE' },
            { label: 'Owner', value: config.github.owner, env: 'GITHUB_OWNER' },
            ...(config.github.repo
              ? [{ label: 'Repository', value: config.github.repo, env: 'GITHUB_REPO' }]
              : []),
            ...(config.github.runnerGroup
              ? [{ label: 'Runner group', value: config.github.runnerGroup, env: 'GITHUB_RUNNER_GROUP' }]
              : []),
            { label: 'Registration URL', value: registry.registrationUrl() },
            { label: 'Credential', value: credential.describe(), env: 'GITHUB_TOKEN' },
            { label: 'API base', value: config.github.apiBaseUrl, env: 'GITHUB_API_BASE_URL' },
          ],
        },
        {
          title: 'Capacity',
          description:
            'The cap is enforced twice — here and again on the VM. Keep them in step; the lower value wins.',
          rows: [
            { label: 'Console cap', value: String(config.runners.cap), env: 'RUNNER_CAP' },
            {
              label: 'VM cap',
              value: vmCap === null ? 'unavailable' : String(vmCap),
              note: 'MAX_RUNNERS in /etc/ci-runner-ctl.conf on the runner VM',
              mismatch: vmCap !== null && vmCap !== config.runners.cap,
            },
            {
              label: 'Default labels',
              value: config.runners.defaultLabels.join(', ') || 'none',
              env: 'RUNNER_DEFAULT_LABELS',
              note: 'Applied to every runner this console creates, on top of GitHub\'s automatic ones.',
            },
            {
              label: 'Protected runners',
              value: config.runners.protectedNames.join(', ') || 'none',
              env: 'RUNNER_PROTECTED_NAMES',
              note: 'Never started, stopped or deleted from here.',
            },
          ],
        },
        {
          title: 'Runner VM',
          description:
            'Reached over SSH with a key pinned to a fixed command allowlist. No arbitrary shell is possible from this console.',
          rows: [
            { label: 'Address', value: `${config.vm.user}@${config.vm.host}:${config.vm.port}`, env: 'RUNNER_VM_HOST' },
            { label: 'Key file', value: config.vm.privateKeyPath, env: 'RUNNER_VM_KEY_PATH' },
            {
              label: 'Pinned host key',
              value: hostKeyFingerprint(config.vm.hostKey),
              env: 'RUNNER_VM_HOST_KEY',
              note: 'Compare with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the VM.',
            },
            {
              label: 'Permitted operations',
              value: ALLOWLIST.join(', '),
              note: 'Anything outside this list is refused by the VM, not by this console.',
            },
          ],
        },
        {
          title: 'Access',
          description: 'Sign-in is real OIDC. Proxy-supplied identity headers are stripped and never trusted.',
          rows: [
            { label: 'Issuer', value: config.oidc.issuer, env: 'OIDC_ISSUER' },
            { label: 'Client ID', value: config.oidc.clientId, env: 'OIDC_CLIENT_ID' },
            {
              label: 'Permitted groups',
              value: config.oidc.allowedGroups.join(', ') || 'any authenticated user',
              env: 'OIDC_ALLOWED_GROUPS',
            },
            { label: 'Session lifetime', value: duration(config.sessionTtlSeconds), env: 'SESSION_TTL_SECONDS' },
            { label: 'Public base URL', value: config.publicBaseUrl, env: 'PUBLIC_BASE_URL' },
          ],
        },
        {
          title: 'Audit',
          rows: [
            { label: 'Log file', value: config.auditLogPath, env: 'AUDIT_LOG_PATH' },
            {
              label: 'Retention',
              value: 'append-only, no rotation',
              note: 'Rotate with logrotate if it grows. The console never rewrites this file.',
            },
          ],
        },
      ],
    };
  });

  app.get('/api/runners/:name/logs', async (req) => {
    requireIdentity(req);
    const { name } = req.params as { name: string };
    if (!RUNNER_NAME.test(name)) throw new HttpError(400, 'Invalid runner name');
    return { lines: await control.logs(name, 200) };
  });

  for (const action of ['start', 'stop', 'restart'] as const) {
    app.post(`/api/runners/:name/${action}`, async (req) => mutate(req, async (identity) => {
      const { name } = req.params as { name: string };
      if (!RUNNER_NAME.test(name)) throw new HttpError(400, 'Invalid runner name');

      const before = await inventory();
      const attempt = { identity, action: `runner.${action}`, target: name, requestId: req.id };
      await eligible(attempt, () => {
        const view = verifiedRunner(before.runners, name);
        if (!view.actions[action]) {
          throw new HttpError(409, `${name} cannot be ${pastTense(action)} in its current state (${view.state}).`);
        }
      });

      return audited(
        audit,
        attempt,
        async () => {
          const result = await control[action](name);
          return { ok: true, ...result };
        },
      );
    }));
  }

  app.post('/api/runners', async (req) => mutate(req, async (identity) => {
    const parsed = createRunnerBody.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, parsed.error.issues[0]?.message ?? 'Invalid request');
    }
    const { name } = parsed.data;
    const labels = dedupe([...config.runners.defaultLabels, ...parsed.data.labels]);

    if (labels.join(',').length > 256 || labels.some((label) => !LABEL.test(label))) {
      throw new HttpError(400, 'Combined labels must be valid and use at most 256 characters.');
    }
    const before = await inventory();
    const attempt = {
      identity,
      action: 'runner.create',
      target: name,
      // Deliberately records the labels but never the registration token.
      params: { labels, scope: config.github.scope, target: registry.describe() },
      requestId: req.id,
    };
    await eligible(attempt, () => {
      if (!before.cap.verified) throw new HttpError(503, 'Runner inventory or VM capacity could not be verified.');
      if (!before.cap.canCreate) {
        // The lower of the console's cap and the VM's own cap is the one in force.
        const vmCap = 'MAX_RUNNERS in /etc/ci-runner-ctl.conf on the runner VM';
        const raise =
          before.headroom.cap < config.runners.cap ? vmCap
          : config.runners.cap < before.headroom.cap ? 'RUNNER_CAP'
          : `RUNNER_CAP and ${vmCap}`;
        throw new HttpError(
          409,
          `This VM is already at its configured limit of ${before.cap.limit} runner ${before.cap.limit === 1 ? 'instance' : 'instances'}.`,
          `Raise ${raise} only if the VM has the CPU and memory to back it, or remove an existing runner first.`,
        );
      }
      if (before.runners.some((r) => r.name.toLowerCase() === name.toLowerCase())) {
        throw new HttpError(
          409,
          `A runner named ${name} already exists.`,
          'Runner names must be unique — reusing one would take over the other runner\'s registration.',
        );
      }
    });

    return audited(
      audit,
      attempt,
      async () => {
        const registration = await registry.createRegistrationToken();
        const created = await control.create({
          name,
          labels,
          url: registry.registrationUrl(),
          runnerGroup: config.github.runnerGroup,
          registrationToken: registration.token,
        });

        return { ok: true, ...created, githubStatus: 'pending' };
      },
    );
  }));

  app.delete('/api/runners/:name', async (req) => mutate(req, async (identity) => {
    const { name } = req.params as { name: string };
    if (!RUNNER_NAME.test(name)) throw new HttpError(400, 'Invalid runner name');

    const before = await inventory();
    const view = await eligible(
      { identity, action: 'runner.delete', target: name, requestId: req.id },
      () => verifiedRunner(before.runners, name),
    );

    return audited(
      audit,
      {
        identity,
        action: 'runner.delete',
        target: name,
        params: { state: view.state, hadLocal: Boolean(view.local), hadGitHub: Boolean(view.github) },
        requestId: req.id,
      },
      async () => {
        if (!view.actions.delete) throw new HttpError(409, 'This runner cannot be deleted in its current state.');
        const id = view.local?.registrationId;
        if (view.local?.registered && id == null) {
          throw new HttpError(409, 'Registration ownership is unavailable. Review this runner on the VM.');
        }
        // Delete only the registration bound to this instance. Keep local recovery
        // information if the GitHub operation fails or cannot be confirmed.
        // A removal token needs the same rights as the deletion, so asking for one first
        // makes a missing permission or a GitHub outage fail before the runner is stopped.
        if (view.github && id === view.github.id) await registry.createRemoveToken();
        if (view.local?.serviceInstalled && view.local.active === 'active') await control.stop(name);
        let deregistered = false;
        if (view.github && id === view.github.id) {
          try {
            await registry.deleteRunner(id);
            deregistered = true;
          } catch (err) {
            // Already removed, e.g. in GitHub's own UI; the listing below confirms it.
            if (!(err instanceof GitHubApiError && err.status === 404)) throw err;
          }
        }
        if (id != null && (await registry.listRunners()).some((runner) => runner.id === id)) {
          throw new HttpError(502, 'GitHub has not confirmed removal. Refresh and retry.');
        }
        await control.remove(name);
        if ((await control.list()).some((runner) => runner.dir === view.local?.dir)) {
          throw new HttpError(502, 'The VM has not confirmed removal. Refresh and retry.');
        }
        return { ok: true, deregistered };
      },
    );
  }));

  app.setErrorHandler((err, req, reply: FastifyReply) => {
    if (err instanceof HttpError) {
      return reply.code(err.status).send({ error: err.message, hint: err.hint });
    }
    if (err instanceof GitHubApiError) {
      req.log.warn({ err: err.message, status: err.status }, 'GitHub API error');
      return reply.code(err.status === 401 ? 502 : err.status).send({ error: err.message, hint: err.hint });
    }
    if (err instanceof AuditUnavailableError) {
      req.log.error({ err: err.message, cause: err.cause instanceof Error ? err.cause.message : err.cause }, 'audit log unavailable');
      return reply.code(503).send({
        error: err.message,
        hint: 'Check AUDIT_LOG_PATH and the permissions and free space of its directory on the console host.',
      });
    }
    if (err instanceof VmError) {
      // The helper explains most failures on stderr. It goes to the journal only.
      req.log.warn({ err: err.message, stderr: err.stderr }, 'runner VM error');
      return reply.code(502).send({ error: err.message });
    }
    const status = (err as { statusCode?: number })?.statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: err instanceof Error ? err.message : "Invalid request" });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'Internal error' });
  });
}

/** A positive whole number of seconds, e.g. "15 minutes", "1 hour", "1 hour 30 minutes". */
function duration(seconds: number): string {
  const amount = (n: number, unit: string) => (n ? [`${n} ${unit}${n === 1 ? '' : 's'}`] : []);
  return [
    ...amount(Math.floor(seconds / 3600), 'hour'),
    ...amount(Math.floor((seconds % 3600) / 60), 'minute'),
    ...amount(seconds % 60, 'second'),
  ].join(' ');
}

function dedupe(values: string[]): string[] {
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))];
}

function pastTense(action: 'start' | 'stop' | 'restart'): string {
  return action === 'stop' ? 'stopped' : `${action}ed`;
}
