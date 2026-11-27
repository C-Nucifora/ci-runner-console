import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import type { GitHubCredential } from '../src/github/credentials.js';
import type { RunnerRegistry } from '../src/github/registry.js';
import { runHealthChecks } from '../src/health.js';
import type { RunnerVmControl } from '../src/vm/ctl.js';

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
