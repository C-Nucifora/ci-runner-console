import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { AuditLog } from '../src/audit.js';
import { SessionStore } from '../src/auth/session.js';
import type { Config } from '../src/config.js';
import type { GitHubCredential } from '../src/github/credentials.js';
import type { GitHubRunner, RunnerRegistry } from '../src/github/registry.js';
import { registerApiRoutes } from '../src/routes/api.js';
import type { Headroom, LocalInstance, RunnerVmControl } from '../src/vm/ctl.js';
import { VmError } from '../src/vm/ssh.js';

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
  deps: { registry?: Partial<RunnerRegistry>; control?: Partial<RunnerVmControl> } = {},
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
    publicBaseUrl,
    sessionTtlSeconds: 3600,
    oidc: { issuer: 'https://idp.example/application/o/ci/', clientId: 'client', clientSecret: 'secret', allowedGroups: [] },
    github: { token: 'token', scope: 'repo', owner: 'example', repo: 'test', apiBaseUrl: 'https://api.github.com' },
    vm: {
      host: 'vm.example', port: 22, user: 'crc-control', privateKeyPath: '/nonexistent',
      hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDQEqrVSvETxmhUwPEVYi2aCfP/S0kAU2zvksU79sSSK',
      connectTimeoutMs: 1000, commandTimeoutMs: 1000,
    },
    runners: { cap: 3, defaultLabels: [], protectedNames: [] },
    auditLogPath: join(dir, 'audit.jsonl'),
    pollIntervalMs: 15_000,
  } as unknown as Config;
  const audit = new AuditLog(config.auditLogPath);
  const sessions = new SessionStore('x'.repeat(40), 3600);
  const session = sessions.create({ sub: 'uid', username: 'operator', email: null, name: null, groups: [] });
  const credential = { getToken: async () => 'token', describe: () => 'personal access token' } as GitHubCredential;
  const app = Fastify();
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
