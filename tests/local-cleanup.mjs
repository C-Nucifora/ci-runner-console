import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile, mkdir, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { registerApiRoutes } from '../dist/routes/api.js';
import { SESSION_COOKIE } from '../dist/routes/auth.js';

async function fixture(t, { registered = false, busy = false, collision = false, protectedRunner = false, retained = false, verificationFails = false } = {}) {
  const name = 'bananazon-03';
  let locals = [{ name, dir: `/synthetic/${name}`, registered, registrationUrl: null,
    unit: null, serviceInstalled: false, active: null, enabled: null, subState: null,
    activeSince: null, legacy: false }];
  const calls = [];
  let removed = false;
  const registry = {
    registrationUrl: () => 'https://github.com/synthetic', describe: () => 'synthetic',
    async listRunners() {
      if (busy || collision) return [{ name, id: 1, busy, status: 'online', labels: [], os: 'linux' }];
      throw new Error('403 synthetic organization permission denied');
    },
    async createRemoveToken() { calls.push('token'); throw new Error('403 synthetic organization permission denied'); },
    async deleteRunner() { calls.push('github-delete'); throw new Error('unexpected GitHub deletion'); },
  };
  const control = {
    async list() {
      if (removed && verificationFails) throw new Error('synthetic VM unavailable');
      return locals;
    },
    async headroom() { return { cap: 40, instances: locals.length, remaining: 39 }; },
    async remove(...args) { calls.push(args); removed = true; if (!retained) locals = []; return { deregisteredLocally: true }; },
  };
  const app = Fastify();
  await app.register(cookie);
  registerApiRoutes(app, {
    config: { publicBaseUrl: 'https://console.invalid', runners: { cap: 40, protectedNames: protectedRunner ? [name] : [] } },
    sessions: { get: () => ({ sub: 'synthetic', username: 'tester', email: null, name: null, groups: [] }) },
    registries: { primary: registry, forRegistrationUrl: () => registry }, control,
    credential: {}, audit: { record: async () => {} },
  });
  t.after(() => app.close());
  const response = await app.inject({ method: 'DELETE', url: `/api/runners/${name}`,
    headers: { origin: 'https://console.invalid', cookie: `${SESSION_COOKIE}=synthetic` } });
  return { response, calls };
}

test('unregistered local cleanup succeeds without GitHub permissions or mutations', async t => {
  const { response, calls } = await fixture(t);
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(calls, [['bananazon-03']]);
  assert.deepEqual(response.json().steps, ['unregistered local instance removed']);
});

test('cleanup must verify absence on the VM', async t => {
  for (const options of [{ retained: true }, { verificationFails: true }]) {
    const { response } = await fixture(t, options);
    assert.notEqual(response.statusCode, 200);
  }
});

test('registered runners still require a GitHub removal token', async t => {
  const { response, calls } = await fixture(t, { registered: true });
  assert.notEqual(response.statusCode, 200);
  assert.deepEqual(calls, ['token']);
});

test('busy, protected and duplicate-name runners are untouched', async t => {
  for (const options of [{ registered: true, busy: true }, { protectedRunner: true }, { collision: true }]) {
    const { response, calls } = await fixture(t, options);
    assert.ok([403, 409].includes(response.statusCode), response.body);
    assert.deepEqual(calls, []);
  }
});

test('VM authoritatively refuses tokenless cleanup after metadata appears', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ci-cleanup-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Load function definitions only. No root dispatch or production paths execute.
  let definitions = (await readFile(new URL('../vm/ci-runner-ctl', import.meta.url), 'utf8')).split('# ---------------------------------------------------------------- dispatch')[0];
  definitions = definitions.replace(/^CONF=.*$/m, 'CONF=/dev/null')
    .replace(/^RUNNERS_DIR=.*$/m, 'RUNNERS_DIR="$FIXTURE_ROOT/runners"')
    .replace(/^LEGACY_DIR=.*$/m, 'LEGACY_DIR="$FIXTURE_ROOT/legacy"')
    .replace(/^DIST_DIR=.*$/m, 'DIST_DIR="$FIXTURE_ROOT/dist"');
  const script = join(root, 'helper');
  await writeFile(script, `${definitions}\nsudo() { echo unexpected-sudo >&2; return 99; }\nsystemctl() { echo unexpected-systemctl >&2; return 99; }\ncmd_remove "$1"\n`);
  for (const marker of [null, '.runner', '.credentials', '.service']) {
    const dir = join(root, 'runners', 'bananazon-03');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'config.sh'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
    if (marker) await writeFile(join(dir, marker), marker === '.runner' ? '{}' : 'synthetic');
    const result = spawnSync('bash', [script, 'bananazon-03'], { input: '', encoding: 'utf8', env: { ...process.env, FIXTURE_ROOT: root } });
    assert.doesNotMatch(result.stderr, /unexpected-/);
    if (marker) {
      assert.notEqual(result.status, 0, marker);
      await access(dir);
      await rm(dir, { recursive: true });
    } else {
      assert.equal(result.status, 0, result.stdout + result.stderr);
      await assert.rejects(access(dir));
    }
  }
});
