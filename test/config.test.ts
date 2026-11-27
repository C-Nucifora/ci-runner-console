import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';

/** Every variable loadConfig reads, so the test's own environment cannot leak in. */
const READ = [
  'HOST', 'PORT', 'PUBLIC_BASE_URL', 'SESSION_SECRET', 'SESSION_SECRET_FILE', 'SESSION_TTL_SECONDS',
  'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_CLIENT_SECRET_FILE', 'OIDC_ALLOWED_GROUPS',
  'OIDC_REQUEST_TIMEOUT_MS', 'GITHUB_TOKEN', 'GITHUB_TOKEN_FILE', 'GITHUB_SCOPE', 'GITHUB_OWNER', 'GITHUB_REPO',
  'GITHUB_RUNNER_GROUP', 'GITHUB_API_BASE_URL', 'GITHUB_REQUEST_TIMEOUT_MS', 'RUNNER_VM_HOST', 'RUNNER_VM_PORT',
  'RUNNER_VM_USER', 'RUNNER_VM_KEY_PATH', 'RUNNER_VM_HOST_KEY', 'RUNNER_VM_HOST_KEY_FILE',
  'RUNNER_VM_CONNECT_TIMEOUT_MS', 'RUNNER_VM_COMMAND_TIMEOUT_MS', 'RUNNER_CAP', 'RUNNER_DEFAULT_LABELS',
  'RUNNER_PROTECTED_NAMES', 'AUDIT_LOG_PATH', 'POLL_INTERVAL_MS',
];

const valid: Record<string, string> = {
  PUBLIC_BASE_URL: 'https://ci-runners.example.com',
  SESSION_SECRET: 's'.repeat(40),
  OIDC_ISSUER: 'https://auth.example.com/application/o/ci-runners/',
  OIDC_CLIENT_ID: 'client',
  OIDC_CLIENT_SECRET: 'secret',
  GITHUB_TOKEN: 'token',
  GITHUB_SCOPE: 'repo',
  GITHUB_OWNER: 'example',
  GITHUB_REPO: 'test',
  RUNNER_VM_HOST: 'vm.example',
  RUNNER_VM_KEY_PATH: '/nonexistent/key',
  RUNNER_VM_HOST_KEY: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDQEqrVSvETxmhUwPEVYi2aCfP/S0kAU2zvksU79sSSK',
};

/** Returns a loader that runs loadConfig on a valid environment plus `overrides`; the real one is restored afterwards. */
function configWith(t: TestContext) {
  const saved = Object.fromEntries(READ.map((name) => [name, process.env[name]]));
  const apply = (values: Record<string, string | undefined>) => {
    for (const name of READ) {
      const value = values[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  t.after(() => apply(saved));
  return (overrides: Record<string, string> = {}) => {
    apply({ ...valid, ...overrides });
    return loadConfig();
  };
}

test('PUBLIC_BASE_URL values that could never be the console\'s address are refused at startup', (t) => {
  const load = configWith(t);
  for (const value of [
    'ftp://ci-runners.example.com',
    'https://operator:password@ci-runners.example.com',
    'https://ci-runners.example.com/?tab=1',
    'https://ci-runners.example.com/#top',
  ]) {
    assert.throws(() => load({ PUBLIC_BASE_URL: value }), /PUBLIC_BASE_URL/, value);
  }
  // Spellings that browsers normalise are still accepted, and kept as written for
  // the OIDC redirect URI registered with the identity provider.
  for (const value of ['https://CI-Runners.example.com', 'HTTPS://ci-runners.example.com:443/', 'http://10.0.0.5:8080']) {
    assert.equal(load({ PUBLIC_BASE_URL: value }).publicBaseUrl, value.replace(/\/+$/, ''), value);
  }
});

test('timer settings longer than Node can wait are refused at startup, naming the setting', (t) => {
  const load = configWith(t);
  for (const name of [
    'RUNNER_VM_CONNECT_TIMEOUT_MS',
    'RUNNER_VM_COMMAND_TIMEOUT_MS',
    'POLL_INTERVAL_MS',
    'GITHUB_REQUEST_TIMEOUT_MS',
    'OIDC_REQUEST_TIMEOUT_MS',
  ]) {
    // Node would run a longer timer after 1 ms, timing out every call at once.
    assert.throws(() => load({ [name]: '9999999999' }), new RegExp(`${name} must be at most 2147483647`), name);
    assert.doesNotThrow(() => load({ [name]: '2147483647' }), name);
  }
});

test('default runner labels that every create would reject are refused at startup', (t) => {
  const load = configWith(t);
  for (const value of ['gpu, big memory', 'gpu,lin/ux', `gpu,${'x'.repeat(40)}`, Array.from({ length: 30 }, (_, i) => `label-${i}`).join(',')]) {
    assert.throws(() => load({ RUNNER_DEFAULT_LABELS: value }), /RUNNER_DEFAULT_LABELS/, value);
  }
  assert.deepEqual(load({ RUNNER_DEFAULT_LABELS: ' gpu, linux.x64 ,' }).runners.defaultLabels, ['gpu', 'linux.x64']);
});

test('a default label that config.sh would read as an option is refused at startup', (t) => {
  const load = configWith(t);
  for (const value of ['--replace', 'gpu,-x']) {
    assert.throws(() => load({ RUNNER_DEFAULT_LABELS: value }), /RUNNER_DEFAULT_LABELS/, value);
  }
});

test('settings left unset take their documented defaults', (t) => {
  const config = configWith(t)();
  assert.deepEqual(
    {
      host: config.host, port: config.port, sessionTtlSeconds: config.sessionTtlSeconds, allowedGroups: config.oidc.allowedGroups,
      oidcTimeout: config.oidc.requestTimeoutMs, apiBaseUrl: config.github.apiBaseUrl, githubTimeout: config.github.requestTimeoutMs,
      vmPort: config.vm.port, vmUser: config.vm.user, connect: config.vm.connectTimeoutMs, command: config.vm.commandTimeoutMs,
      runners: config.runners, auditLogPath: config.auditLogPath, pollIntervalMs: config.pollIntervalMs,
    },
    {
      host: '0.0.0.0', port: 8080, sessionTtlSeconds: 28_800, allowedGroups: [], oidcTimeout: 30_000,
      apiBaseUrl: 'https://api.github.com', githubTimeout: 30_000, vmPort: 22, vmUser: 'crc-control', connect: 15_000,
      command: 180_000, runners: { cap: 3, defaultLabels: [], protectedNames: [] },
      auditLogPath: '/var/lib/ci-runner-console/audit.jsonl', pollIntervalMs: 15_000,
    },
  );
});

test('a secret can come from a file, which wins over the variable, and an empty one counts as missing', async (t) => {
  const load = configWith(t);
  const dir = await mkdtemp(join(tmpdir(), 'console-config-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = async (name: string, contents: string) => {
    await writeFile(join(dir, name), contents, { mode: 0o600 });
    return join(dir, name);
  };
  const config = load({
    SESSION_SECRET: '', SESSION_SECRET_FILE: await file('session', `${'f'.repeat(40)}\n`),
    OIDC_CLIENT_SECRET: 'from-the-environment', OIDC_CLIENT_SECRET_FILE: await file('oidc', '  from-the-file\n'),
    GITHUB_TOKEN: '', GITHUB_TOKEN_FILE: await file('github', 'github_pat_from_file\n'),
    RUNNER_VM_HOST_KEY: '', RUNNER_VM_HOST_KEY_FILE: await file('hostkey', `${valid.RUNNER_VM_HOST_KEY}\n`),
  });
  assert.deepEqual(
    [config.sessionSecret, config.oidc.clientSecret, config.github.token, config.vm.hostKey],
    ['f'.repeat(40), 'from-the-file', 'github_pat_from_file', valid.RUNNER_VM_HOST_KEY],
  );
  for (const [name, path] of [['SESSION_SECRET', 'sessionSecret'], ['OIDC_CLIENT_SECRET', 'oidc.clientSecret'], ['GITHUB_TOKEN', 'github.token'], ['RUNNER_VM_HOST_KEY', 'vm.hostKey']]) {
    assert.throws(() => load({ [name!]: '' }), new RegExp(`Invalid configuration:\n  ${path!.replace('.', '\\.')}: `), name);
  }
  assert.throws(() => load({ SESSION_SECRET: 'x'.repeat(31) }), /SESSION_SECRET must be at least 32 characters/);
  assert.throws(() => load({ GITHUB_TOKEN_FILE: join(dir, 'missing') }), /ENOENT/);
});

test('the GitHub scope decides which of GITHUB_REPO and GITHUB_RUNNER_GROUP apply', (t) => {
  const load = configWith(t);
  assert.throws(() => load({ GITHUB_REPO: '' }), /GITHUB_REPO is required when GITHUB_SCOPE=repo/);
  assert.throws(() => load({ GITHUB_RUNNER_GROUP: 'builders' }), /GITHUB_RUNNER_GROUP is only meaningful when GITHUB_SCOPE=org/);
  assert.throws(() => load({ GITHUB_SCOPE: 'enterprise' }), /github\.scope/);
  const org = load({ GITHUB_SCOPE: 'org', GITHUB_REPO: '', GITHUB_RUNNER_GROUP: ' Linux builders ' });
  assert.deepEqual({ scope: org.github.scope, repo: org.github.repo, group: org.github.runnerGroup }, { scope: 'org', repo: '', group: 'Linux builders' });
  assert.equal(load().github.repo, 'test');
});

test('list settings are split on commas only, and numbers must be in range', (t) => {
  const load = configWith(t);
  const lists = load({ OIDC_ALLOWED_GROUPS: 'CI Runners, ops ,,', RUNNER_PROTECTED_NAMES: ' actions-runner ,ci-vm' });
  assert.deepEqual(lists.oidc.allowedGroups, ['CI Runners', 'ops']);
  assert.deepEqual(lists.runners.protectedNames, ['actions-runner', 'ci-vm']);
  for (const [name, value] of [
    ['PORT', '0'], ['PORT', '65536'], ['PORT', 'http'], ['RUNNER_VM_PORT', '0'], ['RUNNER_CAP', '0'], ['RUNNER_CAP', '1.5'],
    ['SESSION_TTL_SECONDS', '-1'], ['POLL_INTERVAL_MS', '0'], ['PUBLIC_BASE_URL', 'ci-runners.example.com'],
    ['OIDC_ISSUER', 'auth.example.com'], ['GITHUB_API_BASE_URL', 'api.github.com'],
  ] as const) {
    assert.throws(() => load({ [name]: value }), /Invalid configuration:/, `${name}=${value}`);
  }
  assert.equal(load({ PORT: '443', RUNNER_CAP: '12' }).runners.cap, 12);
});
