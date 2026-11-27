import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { AuditLog } from '../src/audit.js';
import { SessionStore } from '../src/auth/session.js';
import type { Config } from '../src/config.js';
import type { GitHubCredential } from '../src/github/credentials.js';
import { GitHubApiError, type GitHubRunner, type RunnerRegistry } from '../src/github/registry.js';
import { registerApiRoutes } from '../src/routes/api.js';
import { RunnerVmControl, type Headroom, type LocalInstance } from '../src/vm/ctl.js';
import { RunnerVm, VmError } from '../src/vm/ssh.js';

const publicBaseUrl = 'https://console.example';

const headroom: Headroom = {
  managedProtocol: 1, cap: 3, instances: 0, remaining: 3, cpus: 4,
  load: { one: 0, five: 0, fifteen: 0 },
  memory: { totalBytes: 1, availableBytes: 1 },
  disk: { totalBytes: 1, freeBytes: 1 },
};

function managed(name: string, extra: Partial<LocalInstance> = {}): LocalInstance {
  return {
    dir: `/opt/runners/${name}`, name, unit: `ci-runner-${name}.service`, registered: true, registrationId: 10,
    managed: true, serviceInstalled: true, active: 'active', enabled: 'enabled', subState: 'running',
    activeSince: null, legacy: false, ...extra,
  };
}

function registration(name: string, extra: Partial<GitHubRunner> = {}): GitHubRunner {
  return { id: 10, name, os: 'linux', status: 'online', busy: false, labels: [], ...extra };
}

/** The real API routes over stubbed GitHub and VM clients, signed in as `operator`. */
async function apiApp(
  t: TestContext,
  deps: {
    registry?: Partial<RunnerRegistry>;
    control?: Partial<RunnerVmControl>;
    auditLogPath?: string;
    /** Collects the server's log lines. */
    log?: string[];
    /** PUBLIC_BASE_URL as configured; the browser still sends `publicBaseUrl` as its Origin. */
    publicBaseUrl?: string;
    /** RUNNER_CAP. */
    cap?: number;
    sessionTtlSeconds?: number;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'console-api-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const registry = {
    listRunners: async () => [],
    createRegistrationToken: async () => ({ token: 'registration-token', expiresAt: '' }),
    createRemoveToken: async () => ({ token: 'removal-token', expiresAt: '' }),
    deleteRunner: async () => undefined,
    registrationUrl: () => 'https://github.com/example/test',
    describe: () => 'repository example/test',
    ...deps.registry,
  } as RunnerRegistry;
  const control = {
    list: async () => [],
    headroom: async () => headroom,
    logs: async () => [],
    start: async (name: string) => ({ name, unit: `ci-runner-${name}.service`, active: 'active' }),
    stop: async (name: string) => ({ name, unit: `ci-runner-${name}.service`, active: 'inactive' }),
    restart: async (name: string) => ({ name, unit: `ci-runner-${name}.service`, active: 'active' }),
    create: async () => ({ name: 'n', dir: '/opt/runners/n', unit: 'ci-runner-n.service', active: 'active', registrationId: 1 }),
    remove: async (name: string) => ({ name }),
    ...deps.control,
  } as unknown as RunnerVmControl;
  const config = {
    publicBaseUrl: deps.publicBaseUrl ?? publicBaseUrl,
    sessionTtlSeconds: deps.sessionTtlSeconds ?? 3600,
    oidc: { issuer: 'https://idp.example/application/o/ci/', clientId: 'client', clientSecret: 'secret', allowedGroups: [] },
    github: { token: 'token', scope: 'repo', owner: 'example', repo: 'test', apiBaseUrl: 'https://api.github.com' },
    vm: {
      host: 'vm.example', port: 22, user: 'crc-control', privateKeyPath: '/nonexistent',
      hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDQEqrVSvETxmhUwPEVYi2aCfP/S0kAU2zvksU79sSSK',
      connectTimeoutMs: 1000, commandTimeoutMs: 1000,
    },
    runners: { cap: deps.cap ?? 3, defaultLabels: [], protectedNames: [] },
    auditLogPath: deps.auditLogPath ?? join(dir, 'audit.jsonl'),
    pollIntervalMs: 15_000,
  } as unknown as Config;
  const audit = new AuditLog(config.auditLogPath);
  const sessions = new SessionStore('x'.repeat(40), 3600);
  const session = sessions.create({ sub: 'uid', username: 'operator', email: null, name: null, groups: [] });
  const credential = { getToken: async () => 'token', describe: () => 'personal access token' } as GitHubCredential;
  const log = deps.log;
  const app = log ? Fastify({ logger: { stream: { write: (line: string) => log.push(line) } } }) : Fastify();
  await app.register(cookie);
  registerApiRoutes(app, { config, sessions, registry, credential, control, audit });
  t.after(() => app.close());
  const inject = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url, cookies: { crc_session: session }, headers: { origin: publicBaseUrl }, ...(payload ? { payload } : {}) });
  return { app, inject, audit, session };
}

test('a runner VM outage is reported as such, not as an internal error', async (t) => {
  const { inject } = await apiApp(t, {
    control: { list: async () => { throw new VmError('runner VM connection failed: connect ECONNREFUSED'); } },
  });
  for (const [method, url] of [
    ['GET', '/api/inventory'],
    ['POST', '/api/runners/r1/start'],
    ['POST', '/api/runners'],
    ['DELETE', '/api/runners/r1'],
  ] as const) {
    const res = await inject(method, url, method === 'POST' && url === '/api/runners' ? { name: 'r2' } : undefined);
    assert.equal(res.statusCode, 502, `${method} ${url}`);
    assert.match(res.json().error, /^Cannot reach the runner VM: runner VM connection failed: connect ECONNREFUSED/);
  }
});

test('callers who are not signed in or not same-origin are refused while a mutation runs', async (t) => {
  let entered!: () => void;
  let release!: () => void;
  const inFlight = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { app, inject, session } = await apiApp(t, {
    registry: { listRunners: async () => { entered(); await gate; return [registration('r1', { status: 'offline' })]; } },
    control: { list: async () => [managed('r1', { active: 'inactive' })] },
  });
  const running = inject('POST', '/api/runners/r1/start');
  await inFlight;
  for (const [method, url, payload] of [
    ['POST', '/api/runners/r1/stop', undefined],
    ['POST', '/api/runners', { name: 'r2' }],
    ['DELETE', '/api/runners/r1', undefined],
  ] as const) {
    const request = { method, url, ...(payload ? { payload } : {}) };
    const anonymous = await app.inject({ ...request, headers: { origin: publicBaseUrl } });
    assert.equal(anonymous.statusCode, 401, `${method} ${url} without a session`);
    const forged = await app.inject({ ...request, headers: { origin: publicBaseUrl }, cookies: { crc_session: 'forged.cookie' } });
    assert.equal(forged.statusCode, 401, `${method} ${url} with a forged session`);
    const crossOrigin = await app.inject({ ...request, headers: { origin: 'https://evil.example' }, cookies: { crc_session: session } });
    assert.equal(crossOrigin.statusCode, 403, `${method} ${url} from another origin`);
    assert.equal((await inject(method, url, payload)).statusCode, 409, `${method} ${url} from another operator`);
  }
  release();
  assert.equal((await running).statusCode, 200);
});

test('refused privileged attempts are recorded against the caller', async (t) => {
  const { inject, audit } = await apiApp(t, {
    registry: { listRunners: async () => [registration('busy', { id: 11, busy: true })] },
    control: { list: async () => [managed('legacy', { managed: false, registrationId: null }), managed('busy', { registrationId: 11 })] },
  });
  for (const [method, url, payload, action, target, status] of [
    ['POST', '/api/runners/legacy/stop', undefined, 'runner.stop', 'legacy', 403],
    ['POST', '/api/runners/busy/restart', undefined, 'runner.restart', 'busy', 409],
    ['DELETE', '/api/runners/legacy', undefined, 'runner.delete', 'legacy', 403],
    ['POST', '/api/runners', { name: 'BUSY' }, 'runner.create', 'BUSY', 409],
  ] as const) {
    const res = await inject(method, url, payload);
    assert.equal(res.statusCode, status, `${method} ${url}`);
    const [entry] = await audit.tail(1);
    assert.deepEqual(
      { actor: entry?.actor.username, action: entry?.action, target: entry?.target, outcome: entry?.outcome, error: entry?.error },
      { actor: 'operator', action, target, outcome: 'failure', error: res.json().error },
      `${method} ${url}`,
    );
  }
  assert.equal((await audit.tail()).length, 4, 'one entry per refusal');
});

test('a refusal is still reported as such when the audit log is unwritable', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'console-api-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'file'), '');
  const journal = t.mock.method(console, 'error', () => undefined);
  const { inject } = await apiApp(t, {
    control: { list: async () => [managed('legacy', { managed: false, registrationId: null })] },
    auditLogPath: join(dir, 'file', 'audit.jsonl'),
  });
  const res = await inject('POST', '/api/runners/legacy/stop');
  assert.equal(res.statusCode, 403);
  assert.equal(journal.mock.callCount(), 1);
  assert.match(String(journal.mock.calls[0]?.arguments[0]), /refused operation/);
});

/** A real RunnerVm client whose SSH transport is replaced by `run`. */
async function vmClient(t: TestContext, run: RunnerVm['run']) {
  const dir = await mkdtemp(join(tmpdir(), 'console-api-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'sec1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  await writeFile(join(dir, 'key'), privateKey, { mode: 0o600 });
  const vm = new RunnerVm({
    host: 'vm.example', port: 22, user: 'crc-control', privateKeyPath: join(dir, 'key'),
    hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDQEqrVSvETxmhUwPEVYi2aCfP/S0kAU2zvksU79sSSK',
    connectTimeoutMs: 1000, commandTimeoutMs: 1000,
  });
  t.mock.method(vm, 'run', run);
  return new RunnerVmControl(vm);
}

test('the runner VM\'s own explanation of a failure reaches the journal', async (t) => {
  const vm = await vmClient(t, async () => ({ code: 1, stdout: '', stderr: 'sudo: a password is required\n' }));
  const log: string[] = [];
  const { inject } = await apiApp(t, { control: { logs: vm.logs.bind(vm) }, log });
  const res = await inject('GET', '/api/runners/r1/logs');
  assert.equal(res.statusCode, 502);
  assert.equal(res.json().error, 'unexpected reply from runner VM (exit 1)');
  assert.ok(log.some((line) => line.includes('sudo: a password is required')), 'stderr is logged');
});

test('a registration token echoed by the runner VM never reaches the journal', async (t) => {
  const vm = await vmClient(t, async (_argv, secret) => ({ code: 1, stdout: '', stderr: `config.sh: token ${secret} was rejected\n` }));
  const log: string[] = [];
  const { inject } = await apiApp(t, { control: { create: vm.create.bind(vm) }, log });
  const res = await inject('POST', '/api/runners', { name: 'r2' });
  assert.equal(res.statusCode, 502);
  assert.ok(log.some((line) => line.includes('config.sh: token [redacted] was rejected')), 'stderr is logged');
  assert.ok(!log.some((line) => line.includes('registration-token')), 'the token is not logged');
  assert.doesNotMatch(res.body, /registration-token/);
});

test('an unusable audit log is named as the reason privileged actions are blocked', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'console-api-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'file'), '');
  let started = false;
  const { inject } = await apiApp(t, {
    registry: { listRunners: async () => [registration('r1', { status: 'offline' })] },
    control: {
      list: async () => [managed('r1', { active: 'inactive' })],
      start: async (name: string) => { started = true; return { name, unit: 'u', active: 'active' }; },
    },
    auditLogPath: join(dir, 'file', 'audit.jsonl'),
  });
  const start = await inject('POST', '/api/runners/r1/start');
  assert.equal(start.statusCode, 503);
  assert.match(start.json().error, /audit log cannot be written/);
  assert.equal(started, false, 'the action does not run without a durable intent');
  const read = await inject('GET', '/api/audit');
  assert.equal(read.statusCode, 503);
  assert.match(read.json().error, /audit log cannot be read/);
});

test('the console\'s own pages are not refused because PUBLIC_BASE_URL is spelled differently', async (t) => {
  for (const configured of ['https://Console.Example', 'https://console.example:443', 'HTTPS://console.example']) {
    const { inject } = await apiApp(t, { publicBaseUrl: configured });
    const res = await inject('POST', '/api/runners/r1/start');
    assert.equal(res.statusCode, 404, `${configured}: ${res.body}`);
  }
  const { app, session } = await apiApp(t, { publicBaseUrl: 'https://Console.Example' });
  for (const origin of ['https://evil.example', 'http://console.example', 'null']) {
    const res = await app.inject({ method: 'POST', url: '/api/runners/r1/start', cookies: { crc_session: session }, headers: { origin } });
    assert.equal(res.statusCode, 403, origin);
  }
});

test('a full VM names the limit that is actually binding', async (t) => {
  for (const [consoleCap, vmCap, raise] of [
    [3, 1, /^Raise MAX_RUNNERS in \/etc\/ci-runner-ctl\.conf on the runner VM /],
    [1, 3, /^Raise RUNNER_CAP /],
    [2, 2, /^Raise RUNNER_CAP and MAX_RUNNERS /],
  ] as const) {
    const full = Math.min(consoleCap, vmCap);
    const { inject } = await apiApp(t, {
      cap: consoleCap,
      control: {
        list: async () => Array.from({ length: full }, (_, i) => managed(`r${i}`, { registrationId: 10 + i })),
        headroom: async () => ({ ...headroom, cap: vmCap, instances: full, remaining: 0 }),
      },
    });
    const res = await inject('POST', '/api/runners', { name: 'new-runner' });
    assert.equal(res.statusCode, 409, `console ${consoleCap}, VM ${vmCap}`);
    assert.match(res.json().hint, raise, `console ${consoleCap}, VM ${vmCap}`);
    if (full === 1) assert.match(res.json().error, /limit of 1 runner instance\./);
  }
});

test('Settings shows the session lifetime as configured, however short', async (t) => {
  for (const [seconds, shown] of [
    [900, '15 minutes'],
    [1799, '29 minutes 59 seconds'],
    [3600, '1 hour'],
    [5400, '1 hour 30 minutes'],
    [28800, '8 hours'],
  ] as const) {
    const { inject } = await apiApp(t, { sessionTtlSeconds: seconds });
    const { groups } = (await inject('GET', '/api/settings')).json() as { groups: { rows: { label: string; value: string }[] }[] };
    const row = groups.flatMap((group) => group.rows).find((r) => r.label === 'Session lifetime');
    assert.equal(row?.value, shown, `${seconds} s`);
  }
});

test('a delete reports whether it deregistered the runner from GitHub', async (t) => {
  for (const [instance, github, deregistered] of [
    [managed('r1'), [registration('r1')], true],
    // Never registered, so there is nothing on GitHub to remove.
    [managed('r1', { registered: false, registrationId: null }), [], false],
  ] as const) {
    let instances: LocalInstance[] = [instance];
    let registrations: GitHubRunner[] = [...github];
    let deleted = 0;
    const { inject } = await apiApp(t, {
      control: { list: async () => instances, remove: async (name: string) => { instances = []; return { name }; } },
      registry: {
        listRunners: async () => registrations,
        deleteRunner: async () => { deleted += 1; registrations = []; },
      },
    });
    const res = await inject('DELETE', '/api/runners/r1');
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { ok: true, deregistered });
    assert.equal(deleted, deregistered ? 1 : 0);
  }
});

test('labels must start with a letter or digit, so none can pass as a config.sh option', async (t) => {
  const { inject } = await apiApp(t);
  for (const label of ['--replace', '-x', '.hidden', '_x']) {
    const res = await inject('POST', '/api/runners', { name: 'new-runner', labels: [label] });
    assert.equal(res.statusCode, 400, label);
    assert.match(res.json().error, /start with a letter or digit/, label);
  }
});

test('a delete GitHub would refuse fails before the runner is stopped', async (t) => {
  const calls: string[] = [];
  const refused = () => { throw new GitHubApiError('Creating a removal token failed: Resource not accessible by personal access token', 403); };
  const { inject } = await apiApp(t, {
    registry: {
      listRunners: async () => [registration('r1')],
      createRemoveToken: async () => { calls.push('github.removeToken'); return refused(); },
      deleteRunner: async () => { calls.push('github.delete'); refused(); },
    },
    control: {
      list: async () => [managed('r1')],
      stop: async (name: string) => { calls.push('vm.stop'); return { name, unit: `ci-runner-${name}.service`, active: 'inactive' }; },
    },
  });
  const res = await inject('DELETE', '/api/runners/r1');
  assert.equal(res.statusCode, 403, res.body);
  assert.deepEqual(calls, ['github.removeToken']);
});

test('a registration GitHub has already removed does not fail the delete', async (t) => {
  for (const targetVisible of [true, false]) {
    let deleteAttempted = false;
    let instances: LocalInstance[] = [managed('r1')];
    let removed = 0;
    const { inject } = await apiApp(t, {
      registry: {
        listRunners: async () => {
          if (!deleteAttempted) return [registration('r1')];
          if (!targetVisible) throw new GitHubApiError('Listing repository runners failed: Not Found', 404);
          return [];
        },
        deleteRunner: async () => {
          deleteAttempted = true;
          throw new GitHubApiError('Deleting the runner registration failed: Not Found', 404);
        },
      },
      control: { list: async () => instances, remove: async (name: string) => { removed += 1; instances = []; return { name }; } },
    });
    const res = await inject('DELETE', '/api/runners/r1');
    if (targetVisible) {
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json(), { ok: true, deregistered: false });
      assert.equal(removed, 1);
    } else {
      // Here the 404 meant the credential can no longer see the target, as the listing shows.
      assert.equal(res.statusCode, 404, res.body);
      assert.match(res.json().error, /^Listing repository runners failed/);
      assert.equal(removed, 0);
    }
  }
});
