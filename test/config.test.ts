import assert from 'node:assert/strict';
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
