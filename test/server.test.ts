import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

/** A port nothing listens on right now. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/**
 * The real server (src/index.ts) started as the service starts it, from a copy of
 * src/ beside a stand-in web build, so no build is needed first. Every address it
 * could reach out to is a closed local port, and no request here makes it try.
 */
test('the server answers every kind of request with its security headers, keeps codes out of its log, and stops on SIGTERM', { timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'console-server-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(repo('src'), join(root, 'src'), { recursive: true });
  await cp(repo('package.json'), join(root, 'package.json'));
  await symlink(repo('node_modules'), join(root, 'node_modules'));
  await mkdir(join(root, 'web/dist/assets'), { recursive: true });
  await writeFile(join(root, 'web/dist/index.html'), '<!doctype html><title>CI Runners</title>');
  await writeFile(join(root, 'web/dist/assets/index-build1-abc.js'), 'export {};\n');
  await writeFile(join(root, 'src/BUILD_ID'), 'build1\n');
  const { privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'sec1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  await writeFile(join(root, 'ssh-key'), privateKey, { mode: 0o600 });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['--import', 'tsx', join(root, 'src/index.ts')], {
    cwd: repo(''),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_BASE_URL: base,
      SESSION_SECRET: 's'.repeat(40),
      OIDC_ISSUER: 'http://127.0.0.1:9/application/o/ci/',
      OIDC_CLIENT_ID: 'client',
      OIDC_CLIENT_SECRET: 'oidc-client-secret-value',
      GITHUB_TOKEN: 'ghp_server-test-token-value',
      GITHUB_SCOPE: 'repo',
      GITHUB_OWNER: 'example',
      GITHUB_REPO: 'test',
      GITHUB_API_BASE_URL: 'http://127.0.0.1:9',
      RUNNER_VM_HOST: '127.0.0.1',
      RUNNER_VM_PORT: '9',
      RUNNER_VM_KEY_PATH: join(root, 'ssh-key'),
      RUNNER_VM_HOST_KEY: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDQEqrVSvETxmhUwPEVYi2aCfP/S0kAU2zvksU79sSSK',
      AUDIT_LOG_PATH: join(root, 'audit.jsonl'),
      LOG_LEVEL: 'info',
    },
  });
  t.after(() => server.kill('SIGKILL'));
  let log = '';
  let errors = '';
  server.stdout.on('data', (chunk: Buffer) => { log += chunk.toString(); });
  server.stderr.on('data', (chunk: Buffer) => { errors += chunk.toString(); });
  const exited = new Promise<number | null>((resolve) => server.once('exit', (code) => resolve(code)));
  await new Promise<void>((resolve, reject) => {
    const ready = () => { if (log.includes('ci-runner-console ready')) resolve(); };
    server.stdout.on('data', ready);
    void exited.then((code) => reject(new Error(`the server exited with ${code}: ${errors}${log}`)));
  });

  const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers, redirect: 'manual' });
  const answers: [string, Response][] = [];
  const answer = async (what: string, response: Promise<Response>) => {
    const res = await response;
    answers.push([what, res]);
    return res;
  };

  const health = await answer('health check', get('/healthz'));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok', service: 'ci-runner-console', buildId: 'build1' });
  assert.equal(health.headers.get('cache-control'), 'no-store');

  // A proxy-asserted identity is not believed, and the attempt is logged.
  const asserted = await answer('signed-out API call', get('/api/me', { 'x-authentik-username': 'admin', 'x-forwarded-user': 'admin' }));
  assert.equal(asserted.status, 401);
  assert.deepEqual(await asserted.json(), { error: 'Not signed in' });

  const unknownApi = await answer('unknown API path', get('/api/nothing-here'));
  assert.equal(unknownApi.status, 404);
  assert.deepEqual(await unknownApi.json(), { error: 'Not found' });

  const asset = await answer('asset', get('/assets/index-build1-abc.js'));
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('cache-control') ?? '', /max-age=31536000.*immutable|immutable.*max-age=31536000/);
  await asset.text();

  const missingAsset = await answer('missing asset', get('/assets/index-build0-old.js'));
  assert.equal(missingAsset.status, 404);
  assert.match(missingAsset.headers.get('content-type') ?? '', /^text\/plain/);
  assert.equal(missingAsset.headers.get('cache-control'), 'no-store');
  assert.equal(await missingAsset.text(), 'Not found');

  const page = await answer('signed-out page', get('/settings?tab=audit', { 'sec-fetch-dest': 'document' }));
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), `/auth/login?returnTo=${encodeURIComponent('/settings?tab=audit')}`);

  // An authorization code in a URL must never reach the log.
  const callback = await answer('sign-in callback', get('/auth/callback?code=leaked-authorization-code&state=x'));
  assert.equal(callback.status, 400);
  await callback.text();

  for (const [what, res] of answers) {
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', what);
    assert.equal(res.headers.get('x-frame-options'), 'DENY', what);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer', what);
    const csp = res.headers.get('content-security-policy') ?? '';
    for (const directive of ["default-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'"]) {
      assert.ok(csp.includes(directive), `${what}: ${directive} in ${csp}`);
    }
  }

  server.kill('SIGTERM');
  assert.equal(await exited, 0, errors);
  const lines = log.trim().split('\n').map((line) => JSON.parse(line) as { msg?: string; headers?: string[]; req?: { url?: string } });
  assert.deepEqual(lines.find((line) => line.headers)?.headers?.sort(), ['x-authentik-username', 'x-forwarded-user']);
  assert.ok(lines.some((line) => line.req?.url === '/auth/callback'), 'requests are logged by path');
  for (const secret of ['leaked-authorization-code', 'oidc-client-secret-value', 'ghp_server-test-token-value', 's'.repeat(40)]) {
    assert.ok(!log.includes(secret), `the log does not contain ${secret}`);
  }
  assert.ok(lines.some((line) => line.msg === 'shutting down once requests in flight have finished'));
});
