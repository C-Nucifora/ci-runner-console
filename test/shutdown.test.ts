import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const src = (path: string) => JSON.stringify(new URL(`../src/${path}`, import.meta.url).href);

/**
 * A console process on a loopback port whose runner start is still waiting for the
 * VM when SIGTERM arrives, as on a deploy or restart.
 */
const consoleProcess = `
const { default: Fastify } = await import('fastify');
const { default: cookie } = await import('@fastify/cookie');
const { AuditLog } = await import(${src('audit.ts')});
const { SessionStore } = await import(${src('auth/session.ts')});
const { registerApiRoutes } = await import(${src('routes/api.ts')});
const { stopGracefully } = await import(${src('shutdown.ts')});

const origin = 'https://console.example';
const instance = {
  dir: '/opt/runners/r1', name: 'r1', unit: 'ci-runner-r1.service', registered: true, registrationId: 10, managed: true,
  serviceInstalled: true, active: 'inactive', enabled: 'enabled', subState: 'dead', activeSince: null, legacy: false,
};
const headroom = {
  managedProtocol: 1, cap: 3, instances: 1, remaining: 2, cpus: 4, load: { one: 0, five: 0, fifteen: 0 },
  memory: { totalBytes: 1, availableBytes: 1 }, disk: { totalBytes: 1, freeBytes: 1 },
};
const control = {
  list: async () => [instance],
  headroom: async () => headroom,
  start: async (name) => {
    process.kill(process.pid, 'SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { name, unit: 'ci-runner-r1.service', active: 'active' };
  },
};
const registry = {
  listRunners: async () => [{ id: 10, name: 'r1', os: 'linux', status: 'offline', busy: false, labels: [] }],
  describe: () => 'repository example/test',
  registrationUrl: () => 'https://github.com/example/test',
};
const config = { publicBaseUrl: origin, runners: { cap: 3, defaultLabels: [], protectedNames: [] } };
const sessions = new SessionStore('x'.repeat(40), 3600);
const session = sessions.create({ sub: 'uid', username: 'operator', email: null, name: null, groups: [] });
const credential = { getToken: async () => 'token', describe: () => 'personal access token' };

const app = Fastify();
await app.register(cookie);
stopGracefully(app);
registerApiRoutes(app, { config, sessions, registry, credential, control, audit: new AuditLog(process.argv[1]) });
await app.listen({ host: '127.0.0.1', port: 0 });
await fetch('http://127.0.0.1:' + app.server.address().port + '/api/runners/r1/start', {
  method: 'POST', headers: { origin, cookie: 'crc_session=' + session },
});
`;

test('a restart lets a runner operation in flight finish and record its outcome', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'console-shutdown-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const auditLog = join(dir, 'audit.jsonl');
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', consoleProcess, auditLog], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(run.signal, null, `the process was killed by ${run.signal}`);
  assert.equal(run.status, 0, run.stderr);
  const outcomes = (await readFile(auditLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { action: string; outcome: string });
  assert.deepEqual(outcomes.map((entry) => `${entry.action}:${entry.outcome}`), ['runner.start:pending', 'runner.start:success']);
});
