import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import type { Config } from '../src/config.js';
import type { GitHubCredential } from '../src/github/credentials.js';
import { GitHubApiError, type RunnerRegistry } from '../src/github/registry.js';
import { runHealthChecks } from '../src/health.js';
import type { Headroom, RunnerVmControl } from '../src/vm/ctl.js';
import { VmError } from '../src/vm/ssh.js';

test('the GitHub quota reset reads the same whatever time zone the server runs in', async (t) => {
  // The quota resets 30.5 minutes from now, at a whole second as GitHub reports it.
  const reset = Math.floor(Date.now() / 1000) + 1830;
  const github = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ resources: { core: { limit: 5000, remaining: 4999, reset, used: 1 } }, rate: {} }));
  });
  await new Promise<void>((resolve) => github.listen(0, '127.0.0.1', resolve));
  const zone = process.env.TZ;
  t.after(() => {
    github.closeAllConnections();
    github.close();
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const config = {
    github: { apiBaseUrl: `http://127.0.0.1:${(github.address() as AddressInfo).port}`, requestTimeoutMs: 5000 },
    vm: { user: 'crc-control', host: 'vm.example', port: 22, hostKey: 'ssh-ed25519 AAAA' },
    // Nothing listens here, so the sign-in check fails at once without leaving this host.
    oidc: { issuer: 'http://127.0.0.1:9/', clientId: 'client', allowedGroups: [] },
  } as unknown as Config;
  const deps = {
    config,
    credential: { getToken: async () => 'token', describe: () => 'personal access token' } as GitHubCredential,
    registry: { describe: () => 'repository o/r', listRunners: async () => [] } as unknown as RunnerRegistry,
    control: { headroom: async () => { throw new Error('not needed'); } } as unknown as RunnerVmControl,
  };
  const quota = async (timeZone: string) => {
    process.env.TZ = timeZone;
    const [githubCheck] = await runHealthChecks(deps);
    return githubCheck?.facts.find((fact) => fact.label === 'API quota')?.value;
  };

  const utc = await quota('UTC');
  assert.equal(await quota('Australia/Sydney'), utc);
  assert.equal(await quota('America/New_York'), utc);
  const at = new Date(reset * 1000).toISOString().slice(11, 16);
  assert.equal(utc, `4999 of 5000 left, resets in 31 min (${at} UTC)`);
});

const healthy: Headroom = {
  managedProtocol: 1, cpus: 4, load: { one: 0, five: 0, fifteen: 0 },
  memory: { totalBytes: 8 * 1024 ** 3, availableBytes: 1 }, disk: { totalBytes: 1, freeBytes: 1 },
  instances: 1, cap: 3, remaining: 2,
};

/**
 * The three health checks against stand-ins: `replies` answers each URL the checks
 * fetch (GitHub's API and the identity provider), and the VM answers `headroom`.
 */
function checks(t: TestContext, opts: {
  replies?: Record<string, () => Response>;
  headroom?: Headroom | Error;
  listRunners?: () => Promise<unknown[]>;
  log?: { warn(obj: object, msg: string): void };
} = {}) {
  const reset = Math.floor(Date.now() / 1000) + 600;
  const replies: Record<string, () => Response> = {
    'https://api.github.test/rate_limit': () => Response.json(
      { resources: { core: { limit: 5000, remaining: 4321, reset, used: 679 } }, rate: {} },
      { headers: { 'x-oauth-scopes': 'repo, admin:org', 'github-authentication-token-expiration': '2026-12-31 00:00:00 UTC' } },
    ),
    'https://idp.test/application/o/ci/.well-known/openid-configuration': () => Response.json({ jwks_uri: 'https://idp.test/jwks' }),
    'https://idp.test/jwks': () => Response.json({ keys: [{ kty: 'RSA', kid: 'k1' }, { kty: 'RSA', kid: 'k2' }] }),
    ...opts.replies,
  };
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    return replies[url]?.() ?? new Response('not found', { status: 404 });
  });
  const config = {
    github: { apiBaseUrl: 'https://api.github.test', requestTimeoutMs: 5000 },
    vm: { user: 'crc-control', host: 'vm.example', port: 22, hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDQEqrVSvETxmhUwPEVYi2aCfP/S0kAU2zvksU79sSSK' },
    oidc: { issuer: 'https://idp.test/application/o/ci/', clientId: 'client', allowedGroups: ['CI Runners'] },
  } as unknown as Config;
  return runHealthChecks({
    config,
    credential: { getToken: async () => 'ghp_token', describe: () => 'classic personal access token' } as GitHubCredential,
    registry: { describe: () => 'repository o/r', listRunners: opts.listRunners ?? (async () => [{}, {}]) } as unknown as RunnerRegistry,
    control: {
      headroom: async () => {
        if (opts.headroom instanceof Error) throw opts.headroom;
        return opts.headroom ?? healthy;
      },
    } as unknown as RunnerVmControl,
    log: opts.log,
  });
}

const facts = (check: { facts: { label: string; value: string }[] } | undefined) =>
  Object.fromEntries((check?.facts ?? []).map((fact) => [fact.label, fact.value]));

test('the health checks report GitHub, the runner VM and sign-in, each with the facts to act on', async (t) => {
  const [github, vm, oidc] = await checks(t);
  assert.deepEqual(
    { id: github?.id, ok: github?.ok, detail: github?.detail },
    { id: 'github', ok: true, detail: 'Authenticated and able to list runners on repository o/r.' },
  );
  const githubFacts = facts(github);
  assert.match(githubFacts['API quota'] ?? '', /^4321 of 5000 left, resets in 10 min \(\d\d:\d\d UTC\)$/);
  assert.deepEqual(
    { ...githubFacts, 'API quota': undefined },
    {
      Target: 'repository o/r', Credential: 'classic personal access token', 'API quota': undefined,
      'Token expiration': '2026-12-31 00:00:00 UTC', 'Token scopes': 'repo, admin:org', 'Runners visible': '2',
    },
  );
  assert.deepEqual({ id: vm?.id, ok: vm?.ok }, { id: 'runner-vm', ok: true });
  assert.deepEqual(facts(vm), {
    Host: 'crc-control@vm.example:22', 'Pinned host key': 'SHA256:GwvPDwPZsGXPy0AO+WQNTeCzMXEaoWIchv8s3PyLO+8',
    Instances: '1 of 3', 'CPU / memory': '4 vCPU, 8.0 GiB total',
  });
  assert.deepEqual({ id: oidc?.id, ok: oidc?.ok }, { id: 'oidc', ok: true });
  assert.deepEqual(facts(oidc), {
    Issuer: 'https://idp.test/application/o/ci/', 'Client ID': 'client', 'Required group': 'CI Runners', 'Signing keys': '2',
  });
});

test('each failing dependency is reported on its own, with the reason', async (t) => {
  for (const [what, opts, failing, reason] of [
    ['a refused GitHub token', { replies: { 'https://api.github.test/rate_limit': () => Response.json({ message: 'Bad credentials' }, { status: 401 }) } }, 'github', /Bad credentials/],
    ['runners GitHub will not list', { listRunners: async () => { throw new GitHubApiError('Listing repository runners failed: Resource not accessible', 403); } }, 'github', /^Listing repository runners failed: Resource not accessible$/],
    ['a VM that cannot be reached', { headroom: new Error('runner VM connection failed: connect EHOSTUNREACH') }, 'runner-vm', /^runner VM connection failed: connect EHOSTUNREACH$/],
    ['an old VM helper', { headroom: { ...healthy, managedProtocol: undefined } }, 'runner-vm', /^Runner VM helper needs upgrading$/],
    ['discovery failing', { replies: { 'https://idp.test/application/o/ci/.well-known/openid-configuration': () => new Response('', { status: 503 }) } }, 'oidc', /^discovery returned HTTP 503$/],
    ['discovery without keys', { replies: { 'https://idp.test/application/o/ci/.well-known/openid-configuration': () => Response.json({}) } }, 'oidc', /^discovery document has no jwks_uri$/],
    ['a key set that fails', { replies: { 'https://idp.test/jwks': () => new Response('', { status: 500 }) } }, 'oidc', /^JWKS returned HTTP 500$/],
    ['an empty key set', { replies: { 'https://idp.test/jwks': () => Response.json({ keys: [] }) } }, 'oidc', /^JWKS is empty/],
  ] as const) {
    await t.test(what, async (t) => {
      const results = await checks(t, opts);
      assert.deepEqual(results.map((check) => check.id), ['github', 'runner-vm', 'oidc']);
      for (const check of results) {
        assert.equal(check.ok, check.id !== failing, `${check.id}: ${check.detail}`);
      }
      assert.match(results.find((check) => check.id === failing)?.detail ?? '', reason);
    });
  }
  await t.test('a VM check that fails keeps the VM\'s own explanation for the journal, not the page', async (t) => {
    const logged: object[] = [];
    const [, vm] = await checks(t, {
      headroom: new VmError('unexpected reply from runner VM (exit 1)', 'sudo: a password is required\n'),
      log: { warn: (obj) => logged.push(obj) },
    });
    assert.equal(vm?.ok, false);
    assert.equal(vm?.detail, 'unexpected reply from runner VM (exit 1)');
    assert.deepEqual(logged, [{ err: 'unexpected reply from runner VM (exit 1)', stderr: 'sudo: a password is required\n' }]);
  });
  await t.test('a fine-grained token, which advertises no scopes', async (t) => {
    const [github] = await checks(t, {
      replies: { 'https://api.github.test/rate_limit': () => Response.json({ resources: { core: { limit: 5000, remaining: 5000, reset: 0, used: 0 } }, rate: {} }) },
    });
    assert.equal(github?.ok, true);
    assert.equal(facts(github)['Token scopes'], 'not advertised (fine-grained token)');
    assert.equal(facts(github)['Token expiration'], undefined);
  });
});
