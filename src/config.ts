import { readFileSync } from 'node:fs';
import { z } from 'zod';

/**
 * Every secret may be supplied either directly (`FOO`) or as a path to a file
 * containing it (`FOO_FILE`). The file form is preferred in production: it keeps
 * secrets out of the process environment, where they would otherwise be readable
 * via `/proc/<pid>/environ` and would leak into any crash dump or `systemctl show`.
 */
function secret(name: string): string | undefined {
  const file = process.env[`${name}_FILE`];
  if (file) return readFileSync(file, 'utf8').trim();
  const direct = process.env[name];
  return direct === undefined || direct === '' ? undefined : direct;
}

const nonEmpty = z.string().trim().min(1);

/**
 * A runner label as the console and the runner VM accept it, in requests and in
 * RUNNER_DEFAULT_LABELS. It starts alphanumeric so it can never pass as a config.sh option.
 */
export const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,38}$/;

/**
 * A duration for a timer. Node runs any timer longer than 2^31-1 ms (about 24.8
 * days) after 1 ms, and browsers wrap it, so a larger value cannot mean what it says.
 */
const milliseconds = (variable: string, fallback: number) =>
  z.coerce
    .number()
    .int()
    .positive()
    .max(2_147_483_647, `${variable} must be at most 2147483647 ms (about 24.8 days)`)
    .default(fallback);

const schema = z.object({
  host: z.string().default('0.0.0.0'),
  port: z.coerce.number().int().min(1).max(65535).default(8080),

  /**
   * The externally reachable origin. Deliberately explicit rather than derived
   * from Host/X-Forwarded-* headers: this value ends up in the OIDC redirect URI,
   * and deriving it from attacker-controllable headers is how redirect-URI
   * confusion bugs happen.
   */
  publicBaseUrl: z.string().url(),

  sessionSecret: nonEmpty.min(32, 'SESSION_SECRET must be at least 32 characters'),
  sessionTtlSeconds: z.coerce.number().int().positive().default(8 * 60 * 60),

  oidc: z.object({
    issuer: z.string().url(),
    clientId: nonEmpty,
    clientSecret: nonEmpty,
    /** If non-empty, the user must hold at least one of these Authentik groups. */
    allowedGroups: z.array(z.string()).default([]),
    /** Deadline for each discovery or token request, so a hung provider fails the sign-in. */
    requestTimeoutMs: milliseconds('OIDC_REQUEST_TIMEOUT_MS', 30_000),
  }),

  github: z.object({
    token: nonEmpty,
    /** Repo-level runners need only `repo`; org-level needs the org runners permission. */
    scope: z.enum(['repo', 'org']),
    owner: nonEmpty,
    repo: z.string().trim().optional(),
    /** Org runner group to place new runners in. Ignored for repo scope. */
    runnerGroup: z.string().trim().optional(),
    apiBaseUrl: z.string().url().default('https://api.github.com'),
    /** Deadline for each GitHub request, body included, so a hung GitHub fails the call. */
    requestTimeoutMs: milliseconds('GITHUB_REQUEST_TIMEOUT_MS', 30_000),
  }),

  vm: z.object({
    host: nonEmpty,
    port: z.coerce.number().int().min(1).max(65535).default(22),
    user: nonEmpty.default('crc-control'),
    privateKeyPath: nonEmpty,
    /**
     * Pinned host key in OpenSSH `authorized_keys` form (`ssh-ed25519 AAAA...`).
     * Without this the first connection would trust whatever answers on the LAN,
     * and the runner VM sits on a flat network the control plane does not own.
     */
    hostKey: nonEmpty,
    connectTimeoutMs: milliseconds('RUNNER_VM_CONNECT_TIMEOUT_MS', 15_000),
    commandTimeoutMs: milliseconds('RUNNER_VM_COMMAND_TIMEOUT_MS', 180_000),
  }),

  runners: z.object({
    cap: z.coerce.number().int().positive().default(3),
    // Every create adds these, so one bad entry would otherwise fail every create.
    defaultLabels: z
      .array(z.string().regex(LABEL, 'RUNNER_DEFAULT_LABELS entries must be 1-39 letters, digits, dots, dashes or underscores, starting with a letter or digit'))
      .refine((labels) => labels.join(',').length <= 256, 'RUNNER_DEFAULT_LABELS must use at most 256 characters in total')
      .default([]),
    /** Refuse to touch these names even if they appear in the inventory. */
    protectedNames: z.array(z.string()).default([]),
  }),

  auditLogPath: nonEmpty.default('/var/lib/ci-runner-console/audit.jsonl'),
  pollIntervalMs: milliseconds('POLL_INTERVAL_MS', 15_000),
});

export type Config = z.infer<typeof schema>;

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loadConfig(): Config {
  const scope = (process.env.GITHUB_SCOPE ?? 'repo') as 'repo' | 'org';

  const parsed = schema.safeParse({
    host: process.env.HOST,
    port: process.env.PORT,
    publicBaseUrl: process.env.PUBLIC_BASE_URL,
    sessionSecret: secret('SESSION_SECRET'),
    sessionTtlSeconds: process.env.SESSION_TTL_SECONDS,
    oidc: {
      issuer: process.env.OIDC_ISSUER,
      clientId: process.env.OIDC_CLIENT_ID,
      clientSecret: secret('OIDC_CLIENT_SECRET'),
      allowedGroups: list(process.env.OIDC_ALLOWED_GROUPS),
      requestTimeoutMs: process.env.OIDC_REQUEST_TIMEOUT_MS,
    },
    github: {
      token: secret('GITHUB_TOKEN'),
      scope,
      owner: process.env.GITHUB_OWNER,
      repo: process.env.GITHUB_REPO,
      runnerGroup: process.env.GITHUB_RUNNER_GROUP,
      apiBaseUrl: process.env.GITHUB_API_BASE_URL,
      requestTimeoutMs: process.env.GITHUB_REQUEST_TIMEOUT_MS,
    },
    vm: {
      host: process.env.RUNNER_VM_HOST,
      port: process.env.RUNNER_VM_PORT,
      user: process.env.RUNNER_VM_USER,
      privateKeyPath: process.env.RUNNER_VM_KEY_PATH,
      hostKey: secret('RUNNER_VM_HOST_KEY'),
      connectTimeoutMs: process.env.RUNNER_VM_CONNECT_TIMEOUT_MS,
      commandTimeoutMs: process.env.RUNNER_VM_COMMAND_TIMEOUT_MS,
    },
    runners: {
      cap: process.env.RUNNER_CAP,
      defaultLabels: list(process.env.RUNNER_DEFAULT_LABELS),
      protectedNames: list(process.env.RUNNER_PROTECTED_NAMES),
    },
    auditLogPath: process.env.AUDIT_LOG_PATH,
    pollIntervalMs: process.env.POLL_INTERVAL_MS,
  });

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }

  const config = parsed.data;

  if (config.github.scope === 'repo' && !config.github.repo) {
    throw new Error('GITHUB_REPO is required when GITHUB_SCOPE=repo');
  }
  if (config.github.scope === 'repo' && config.github.runnerGroup) {
    throw new Error('GITHUB_RUNNER_GROUP is only meaningful when GITHUB_SCOPE=org');
  }
  // The redirect URI is built from this value as written, but the Origin check and the
  // Secure cookie flag use its parsed form, so it must be a plain http(s) address.
  const base = new URL(config.publicBaseUrl);
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new Error('PUBLIC_BASE_URL must be an https:// (or http://) address');
  }
  if (base.username || base.password || /[?#]/.test(config.publicBaseUrl)) {
    throw new Error('PUBLIC_BASE_URL must not contain credentials, a query or a fragment');
  }
  if (config.publicBaseUrl.endsWith('/')) {
    config.publicBaseUrl = config.publicBaseUrl.replace(/\/+$/, '');
  }

  return config;
}
