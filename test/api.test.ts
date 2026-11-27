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

/** The secrets in the configuration the routes are given, so a test can look for them. */
const secrets = {
  githubToken: 'ghp_test-github-token-value',
  oidcClientSecret: 'test-oidc-client-secret-value',
  sessionSecret: 'test-session-secret-value-0123456789abcdef',
};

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
    /** RUNNER_PROTECTED_NAMES, RUNNER_DEFAULT_LABELS and GITHUB_RUNNER_GROUP. */
    protectedNames?: string[];
    defaultLabels?: string[];
    runnerGroup?: string;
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
    sessionSecret: secrets.sessionSecret,
    oidc: { issuer: 'https://idp.example/application/o/ci/', clientId: 'client', clientSecret: secrets.oidcClientSecret, allowedGroups: [] },
    github: {
      token: secrets.githubToken, scope: 'repo', owner: 'example', repo: 'test', apiBaseUrl: 'https://api.github.com',
      ...(deps.runnerGroup ? { runnerGroup: deps.runnerGroup } : {}),
    },
    vm: {
      host: 'vm.example', port: 22, user: 'crc-control', privateKeyPath: '/nonexistent',
      hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDQEqrVSvETxmhUwPEVYi2aCfP/S0kAU2zvksU79sSSK',
      connectTimeoutMs: 1000, commandTimeoutMs: 1000,
    },
    runners: { cap: deps.cap ?? 3, defaultLabels: deps.defaultLabels ?? [], protectedNames: deps.protectedNames ?? [] },
    auditLogPath: deps.auditLogPath ?? join(dir, 'audit.jsonl'),
    pollIntervalMs: 15_000,
  } as unknown as Config;
  const audit = new AuditLog(config.auditLogPath);
  const sessions = new SessionStore(secrets.sessionSecret, 3600);
  const session = sessions.create({ sub: 'uid', username: 'operator', email: null, name: null, groups: [] });
  const credential = { getToken: async () => secrets.githubToken, describe: () => 'personal access token' } as GitHubCredential;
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

/** Stubs for every GitHub and VM call, each recording its name and arguments in `calls`. */
function recording(calls: string[], instances: LocalInstance[] = [], registrations: GitHubRunner[] = []) {
  const record = (call: string, ...args: unknown[]) => calls.push(args.length ? `${call} ${args.map((a) => JSON.stringify(a)).join(' ')}` : call);
  return {
    registry: {
      listRunners: async () => { record('github.list'); return registrations; },
      createRegistrationToken: async () => { record('github.registrationToken'); return { token: 'registration-token', expiresAt: '' }; },
      createRemoveToken: async () => { record('github.removeToken'); return { token: 'removal-token', expiresAt: '' }; },
      deleteRunner: async (id: number) => { record('github.delete', id); },
    },
    control: {
      list: async () => { record('vm.list'); return instances; },
      headroom: async () => { record('vm.headroom'); return headroom; },
      logs: async (name: string, lines?: number) => { record('vm.logs', name, lines); return ['line']; },
      start: async (name: string) => { record('vm.start', name); return { name, unit: `ci-runner-${name}.service`, active: 'active' }; },
      stop: async (name: string) => { record('vm.stop', name); return { name, unit: `ci-runner-${name}.service`, active: 'inactive' }; },
      restart: async (name: string) => { record('vm.restart', name); return { name, unit: `ci-runner-${name}.service`, active: 'active' }; },
      create: async (args: unknown) => { record('vm.create', args); return { name: 'n', dir: '/opt/runners/n', unit: 'ci-runner-n.service', active: 'active', registrationId: 1 }; },
      remove: async (name: string) => { record('vm.remove', name); return { name }; },
    },
  };
}

/** Calls that change something, as opposed to the reads every check makes. */
const changes = (calls: string[]) => calls.filter((call) => !/^(vm\.list|vm\.headroom|github\.list)$/.test(call));

const everyRoute = [
  ['GET', '/api/me'], ['GET', '/api/inventory'], ['GET', '/api/audit'], ['GET', '/api/health'], ['GET', '/api/settings'],
  ['GET', '/api/runners/r1/logs'], ['POST', '/api/runners/r1/start'], ['POST', '/api/runners/r1/stop'],
  ['POST', '/api/runners/r1/restart'], ['POST', '/api/runners'], ['DELETE', '/api/runners/r1'],
] as const;

test('every API route refuses a caller who is not signed in, before GitHub or the VM is asked anything', async (t) => {
  const calls: string[] = [];
  const { app, session, audit } = await apiApp(t, recording(calls, [managed('r1')], [registration('r1')]));
  const now = Date.now();
  const otherServer = new SessionStore('y'.repeat(40), 3600).create({ sub: 'uid', username: 'operator', email: null, name: null, groups: [] });
  for (const [cookie, who] of [[undefined, 'no session'], [otherServer, 'a session another server signed'], [session, 'an expired session']] as const) {
    if (who === 'an expired session') t.mock.method(Date, 'now', () => now + 3600 * 1000 + 1);
    for (const [method, url] of everyRoute) {
      const res = await app.inject({
        method, url, headers: { origin: publicBaseUrl }, ...(cookie ? { cookies: { crc_session: cookie } } : {}),
        ...(url === '/api/runners' ? { payload: { name: 'r2' } } : {}),
      });
      assert.equal(res.statusCode, 401, `${method} ${url} with ${who}`);
      assert.deepEqual(res.json(), { error: 'Not signed in' }, `${method} ${url} with ${who}`);
    }
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await audit.tail(), []);
});

test('an invalid runner name or create request is refused before anything runs', async (t) => {
  const calls: string[] = [];
  const { inject } = await apiApp(t, recording(calls, [managed('r1')], [registration('r1')]));
  // A bare `..` segment is resolved away before routing, as browsers do, so it never gets here.
  for (const name of ['...', '-x', '.hidden', 'a%2Fb', 'a..b', 'x'.repeat(64), '%20r1']) {
    for (const [method, url] of [
      ['POST', `/api/runners/${name}/start`], ['POST', `/api/runners/${name}/stop`], ['POST', `/api/runners/${name}/restart`],
      ['DELETE', `/api/runners/${name}`], ['GET', `/api/runners/${name}/logs`],
    ] as const) {
      const res = await inject(method, url);
      assert.equal(res.statusCode, 400, `${method} ${url}`);
      assert.deepEqual(res.json(), { error: 'Invalid runner name' }, `${method} ${url}`);
    }
  }
  for (const [body, error] of [
    [{}, /expected string/],
    [{ name: '-x' }, /starting with a letter or digit/],
    [{ name: 'a..b' }, /starting with a letter or digit/],
    [{ name: 'x'.repeat(64) }, /1-63 characters/],
    [{ name: 'ok', labels: 'gpu' }, /expected array/],
    [{ name: 'ok', labels: ['gpu', 'big memory'] }, /Labels must start with a letter or digit/],
    [{ name: 'ok', labels: Array.from({ length: 21 }, (_, i) => `l${i}`) }, /too big|at most 20/i],
  ] as const) {
    const res = await inject('POST', '/api/runners', body);
    assert.equal(res.statusCode, 400, JSON.stringify(body));
    assert.match(res.json().error, error, JSON.stringify(body));
  }
  assert.deepEqual(changes(calls), [], 'nothing was changed');
});

test('a protected runner cannot be changed from the console, whatever the case of its name', async (t) => {
  const calls: string[] = [];
  const { inject, audit } = await apiApp(t, {
    ...recording(calls, [managed('prod-runner')], [registration('prod-runner')]),
    protectedNames: ['Prod-Runner'],
  });
  const inventory = (await inject('GET', '/api/inventory')).json() as { runners: { name: string; protectedRunner: boolean; actions: Record<string, boolean> }[] };
  assert.equal(inventory.runners[0]?.protectedRunner, true);
  assert.deepEqual(inventory.runners[0]?.actions, { start: false, stop: false, restart: false, delete: false, logs: false });
  for (const [method, url] of [
    ['POST', '/api/runners/prod-runner/start'], ['POST', '/api/runners/prod-runner/stop'],
    ['POST', '/api/runners/prod-runner/restart'], ['DELETE', '/api/runners/prod-runner'],
  ] as const) {
    const res = await inject(method, url);
    assert.equal(res.statusCode, 403, `${method} ${url}`);
    assert.equal(res.json().error, 'prod-runner is marked as protected and cannot be changed from this console.');
    assert.equal((await audit.tail(1))[0]?.outcome, 'failure', `${method} ${url} is recorded`);
  }
  assert.deepEqual(changes(calls), [], 'nothing was changed');
});

test('nothing is changed while GitHub\'s side of the inventory cannot be verified', async (t) => {
  const calls: string[] = [];
  const stubs = recording(calls, [managed('r1')]);
  const { inject } = await apiApp(t, {
    control: stubs.control,
    registry: { ...stubs.registry, listRunners: async () => { throw new GitHubApiError('Listing repository runners failed: Service Unavailable', 503); } },
  });
  for (const [method, url] of [['POST', '/api/runners/r1/start'], ['POST', '/api/runners/r1/stop'], ['POST', '/api/runners/r1/restart'], ['DELETE', '/api/runners/r1']] as const) {
    const res = await inject(method, url);
    assert.equal(res.statusCode, 503, `${method} ${url}`);
    assert.equal(res.json().error, 'Runner ownership or GitHub state is unavailable.');
  }
  const create = await inject('POST', '/api/runners', { name: 'r2' });
  assert.equal(create.statusCode, 503);
  assert.equal(create.json().error, 'Runner inventory or VM capacity could not be verified.');
  assert.deepEqual(changes(calls), [], 'nothing was changed');
});

test('an action the runner\'s state does not allow is refused without reaching the VM', async (t) => {
  const calls: string[] = [];
  const { inject } = await apiApp(t, recording(
    calls,
    [managed('running'), managed('stopped', { active: 'inactive', registrationId: 11 })],
    [registration('running'), registration('stopped', { id: 11, status: 'offline' })],
  ));
  const start = await inject('POST', '/api/runners/running/start');
  assert.equal(start.statusCode, 409);
  assert.equal(start.json().error, 'running cannot be started in its current state (online).');
  const stop = await inject('POST', '/api/runners/stopped/stop');
  assert.equal(stop.statusCode, 409);
  assert.equal(stop.json().error, 'stopped cannot be stopped in its current state (stopped).');
  assert.equal((await inject('POST', '/api/runners/ghost/start')).statusCode, 404);
  assert.deepEqual(changes(calls), [], 'nothing was changed');

  // And the allowed ones go through, each as its own VM call.
  for (const [url, call] of [['/api/runners/running/stop', 'vm.stop "running"'], ['/api/runners/stopped/start', 'vm.start "stopped"'], ['/api/runners/running/restart', 'vm.restart "running"']] as const) {
    const res = await inject('POST', url);
    assert.equal(res.statusCode, 200, `${url}: ${res.body}`);
    assert.equal(res.json().ok, true);
    assert.equal(changes(calls).at(-1), call);
  }
  const logs = await inject('GET', '/api/runners/running/logs');
  assert.deepEqual(logs.json(), { lines: ['line'] });
  assert.equal(changes(calls).at(-1), 'vm.logs "running" 200');
});

test('a create gives the VM the merged labels, the target and a fresh token, and audits all but the token', async (t) => {
  const calls: string[] = [];
  const { inject, audit } = await apiApp(t, {
    ...recording(calls),
    defaultLabels: ['linux', 'gpu'],
    runnerGroup: 'builders',
  });
  const res = await inject('POST', '/api/runners', { name: ' new-runner ', labels: ['gpu', ' big ', 'linux.x64'] });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { ok: true, name: 'n', dir: '/opt/runners/n', unit: 'ci-runner-n.service', active: 'active', registrationId: 1, githubStatus: 'pending' });
  assert.deepEqual(changes(calls), [
    'github.registrationToken',
    `vm.create ${JSON.stringify({ name: 'new-runner', labels: ['linux', 'gpu', 'big', 'linux.x64'], url: 'https://github.com/example/test', runnerGroup: 'builders', registrationToken: 'registration-token' })}`,
  ]);

  const entries = await audit.tail();
  assert.deepEqual(entries.map((entry) => entry.outcome), ['success', 'pending']);
  for (const entry of entries) {
    assert.deepEqual(
      { actor: entry.actor.username, action: entry.action, target: entry.target, params: entry.params },
      { actor: 'operator', action: 'runner.create', target: 'new-runner', params: { labels: ['linux', 'gpu', 'big', 'linux.x64'], scope: 'repo', target: 'repository example/test' } },
    );
  }
  assert.doesNotMatch(JSON.stringify(entries), /registration-token/);
});

test('a create whose labels add up to more than 256 characters is refused', async (t) => {
  const calls: string[] = [];
  const { inject } = await apiApp(t, { ...recording(calls), defaultLabels: ['linux'] });
  const labels = Array.from({ length: 6 }, (_, i) => `${i}`.repeat(39));
  // 6 x 39 + 5 commas is 239 characters; "linux," in front makes 245, one more label too many.
  assert.equal((await inject('POST', '/api/runners', { name: 'fits', labels })).statusCode, 200);
  const res = await inject('POST', '/api/runners', { name: 'too-many', labels: [...labels, 'abcdefghijk'] });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error, 'Combined labels must be valid and use at most 256 characters.');
  assert.equal(changes(calls).filter((call) => call.startsWith('vm.create')).length, 1, 'only the create that fits reached the VM');
});

test('a delete removes the runner\'s own registration from GitHub before its directory, and checks each step', async (t) => {
  let instances: LocalInstance[] = [managed('r1', { registrationId: 31 })];
  let registrations: GitHubRunner[] = [registration('other', { id: 30 }), registration('r1', { id: 31 })];
  const calls: string[] = [];
  const stubs = recording(calls);
  const { inject, audit } = await apiApp(t, {
    registry: {
      ...stubs.registry,
      listRunners: async () => { calls.push('github.list'); return registrations; },
      deleteRunner: async (id: number) => { calls.push(`github.delete ${id}`); registrations = registrations.filter((r) => r.id !== id); },
    },
    control: {
      ...stubs.control,
      list: async () => { calls.push('vm.list'); return instances; },
      remove: async (name: string) => { calls.push(`vm.remove ${name}`); instances = []; return { name }; },
    },
  });
  const res = await inject('DELETE', '/api/runners/r1');
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { ok: true, deregistered: true });
  // The reads before the first change build the inventory; the ones after confirm each step.
  const firstChange = calls.indexOf('github.removeToken');
  assert.deepEqual(calls.slice(firstChange), [
    'github.removeToken', 'vm.stop "r1"', 'github.delete 31', 'github.list', 'vm.remove r1', 'vm.list',
  ]);
  assert.deepEqual(registrations.map((r) => r.id), [30], 'only the runner\'s own registration was deleted');
  assert.deepEqual((await audit.tail()).map((entry) => `${entry.action}:${entry.outcome}`), ['runner.delete:success', 'runner.delete:pending']);
});

test('a delete stops, and says so, when GitHub or the VM has not confirmed the removal', async (t) => {
  // GitHub still lists the registration after deleting it: the runner directory is kept.
  const calls: string[] = [];
  const stubs = recording(calls, [managed('r1')], [registration('r1')]);
  const { inject, audit } = await apiApp(t, stubs);
  const github = await inject('DELETE', '/api/runners/r1');
  assert.equal(github.statusCode, 502);
  assert.equal(github.json().error, 'GitHub has not confirmed removal. Refresh and retry.');
  assert.ok(calls.includes('github.delete 10'));
  assert.ok(!calls.some((call) => call.startsWith('vm.remove')), 'the runner directory is kept for recovery');
  const [outcome] = await audit.tail(1);
  assert.deepEqual({ outcome: outcome?.outcome, error: outcome?.error }, { outcome: 'failure', error: github.json().error });

  // GitHub confirms, but the VM still lists the runner directory after removing it.
  let deleted = false;
  const vmCalls: string[] = [];
  const vmStubs = recording(vmCalls, [managed('r1')]);
  const second = await apiApp(t, {
    control: vmStubs.control,
    registry: {
      ...vmStubs.registry,
      listRunners: async () => (deleted ? [] : [registration('r1')]),
      deleteRunner: async () => { deleted = true; },
    },
  });
  const vm = await second.inject('DELETE', '/api/runners/r1');
  assert.equal(vm.statusCode, 502);
  assert.equal(vm.json().error, 'The VM has not confirmed removal. Refresh and retry.');
  assert.ok(vmCalls.includes('vm.remove "r1"'));
  assert.equal((await second.audit.tail(1))[0]?.outcome, 'failure');
});

test('GitHub refusing the console\'s credential is not reported as the operator\'s session expiring', async (t) => {
  const { inject } = await apiApp(t, {
    registry: {
      createRegistrationToken: async () => {
        throw new GitHubApiError('Creating a registration token failed: Bad credentials', 401, 'The GitHub token is invalid or has expired.');
      },
    },
  });
  // The web app treats a 401 as its own session ending and asks the operator to sign in again.
  const res = await inject('POST', '/api/runners', { name: 'r2' });
  assert.equal(res.statusCode, 502);
  assert.deepEqual(res.json(), { error: 'Creating a registration token failed: Bad credentials', hint: 'The GitHub token is invalid or has expired.' });
});

test('an unexpected failure is answered without its details, and a malformed body as a bad request', async (t) => {
  const log: string[] = [];
  const { inject, app, session } = await apiApp(t, {
    log,
    registry: { listRunners: async () => [registration('r1', { status: 'offline' })] },
    control: {
      list: async () => [managed('r1', { active: 'inactive' })],
      start: async () => { throw new TypeError('Cannot read properties of undefined (reading \'/etc/ci-runner-ctl.conf\')'); },
    },
  });
  const res = await inject('POST', '/api/runners/r1/start');
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.json(), { error: 'Internal error' });
  assert.ok(log.some((line) => line.includes('ci-runner-ctl.conf')), 'the details go to the journal');

  const malformed = await app.inject({
    method: 'POST', url: '/api/runners', cookies: { crc_session: session },
    headers: { origin: publicBaseUrl, 'content-type': 'application/json' }, payload: '{"name": "r2"',
  });
  assert.equal(malformed.statusCode, 400);
  assert.equal(typeof malformed.json().error, 'string');
});

test('the audit list gives the newest entries first, within its bounds', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'console-api-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = (i: number) => JSON.stringify({ at: new Date(Date.UTC(2026, 10, 1) + i * 1000).toISOString(), requestId: `req-${i}`, action: 'runner.start', outcome: 'success' });
  await writeFile(join(dir, 'audit.jsonl'), `${Array.from({ length: 600 }, (_, i) => entry(i)).join('\n')}\n`);
  const { inject } = await apiApp(t, { auditLogPath: join(dir, 'audit.jsonl') });
  const ids = async (query: string) => ((await inject('GET', `/api/audit${query}`)).json() as { entries: { requestId: string }[] }).entries.map((e) => e.requestId);
  assert.deepEqual(await ids('?limit=3'), ['req-599', 'req-598', 'req-597']);
  assert.deepEqual(await ids('?limit=0'), ['req-599']);
  assert.equal((await ids('')).length, 100);
  assert.equal((await ids('?limit=abc')).length, 100);
  const most = await ids('?limit=100000');
  assert.equal(most.length, 500);
  assert.equal(most.at(-1), 'req-100');
});

test('Settings and the signed-in user never include a secret', async (t) => {
  const { inject } = await apiApp(t);
  const settings = await inject('GET', '/api/settings');
  const me = await inject('GET', '/api/me');
  assert.equal(settings.statusCode, 200);
  assert.equal(me.statusCode, 200);
  for (const [what, body] of [['settings', settings.body], ['me', me.body]] as const) {
    for (const [name, value] of Object.entries(secrets)) {
      assert.ok(!body.includes(value), `${what} contains ${name}`);
    }
  }
  assert.deepEqual(me.json().user, { username: 'operator', email: null, name: null, groups: [] });
});
