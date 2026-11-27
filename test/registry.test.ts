import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import type { Config } from '../src/config.js';
import { PersonalAccessTokenCredential } from '../src/github/credentials.js';
import { createRegistry, GitHubApiError, OrgRunnerRegistry, RepoRunnerRegistry } from '../src/github/registry.js';
import { buildInventory } from '../src/reconcile.js';
import type { Headroom, RunnerVmControl } from '../src/vm/ctl.js';

const credential = { getToken: async () => 'token', describe: () => 'personal access token' };

/** A stand-in GitHub API on a loopback port, reached with a 200 ms request deadline. */
async function github(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return new RepoRunnerRegistry(credential, `http://127.0.0.1:${port}`, 'example', 'test', 200);
}

function runner(id: number) {
  return { id, name: `r${id}`, os: 'linux', status: 'online', busy: false, labels: [{ name: 'self-hosted' }] };
}

const timedOut = (err: unknown) => err instanceof GitHubApiError && /did not respond within 200 ms/.test(err.message);

test('runners are listed across pages, and GitHub\'s answers to a delete come through', async (t) => {
  const registry = await github(t, (req, res) => {
    if (req.method === 'DELETE' && req.url?.endsWith('/404')) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' }).end('{"message":"Not Found"}');
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(204).end();
      return;
    }
    const page = new URL(req.url ?? '/', 'http://github.test').searchParams.get('page') ?? '1';
    const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' };
    if (page === '1') {
      headers.link = `<http://${req.headers.host}/repos/example/test/actions/runners?per_page=100&page=2>; rel="next"`;
    }
    res.writeHead(200, headers).end(JSON.stringify({ total_count: 2, runners: [runner(Number(page))] }));
  });
  assert.deepEqual((await registry.listRunners()).map((r) => [r.id, r.labels]), [[1, ['self-hosted']], [2, ['self-hosted']]]);
  await registry.deleteRunner(1);
  await assert.rejects(registry.deleteRunner(404), (err) => err instanceof GitHubApiError && err.status === 404);
});

test('a GitHub that never answers fails at the deadline instead of holding the console', { timeout: 10_000 }, async (t) => {
  const registry = await github(t, () => {
    /* accepts the request and never answers */
  });
  const started = Date.now();
  await assert.rejects(registry.listRunners(), timedOut);
  assert.ok(Date.now() - started < 2000, `settled after ${Date.now() - started} ms`);

  const headroom = { managedProtocol: 1, cap: 3, instances: 0, remaining: 3 } as Headroom;
  const control = { list: async () => [], headroom: async () => headroom } as unknown as RunnerVmControl;
  const inventory = await buildInventory(registry, control, { cap: 3, protectedNames: [] });
  assert.match(inventory.warnings.join('\n'), /GitHub could not be queried/);
});

test('a reply that stalls or breaks off part-way fails instead of reading as no runners', { timeout: 10_000 }, async (t) => {
  for (const [how, finish, expected] of [
    ['stalls', () => undefined, timedOut],
    ['breaks off', (res: ServerResponse) => res.destroy(), (err: unknown) => err instanceof GitHubApiError],
  ] as const) {
    const registry = await github(t, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': '1000' });
      res.write('{"total_count":1,"runners":[');
      setTimeout(() => finish(res), 20);
    });
    await assert.rejects(registry.listRunners(), expected, how);
  }
});

test('a rate-limited request is not blamed on missing permissions', async (t) => {
  const reset = Math.floor(Date.UTC(2026, 10, 27, 14, 5) / 1000);
  const replies: Array<[number, Record<string, string>, string, RegExp, RegExp]> = [
    [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }, 'API rate limit exceeded for user ID 1.',
      /rate limit.*resets at 14:05 UTC/, /administration rights/],
    [429, { 'retry-after': '60' }, 'You have exceeded a secondary rate limit.', /rate limit.*retry in 60 s/, /administration rights/],
    [403, {}, 'Resource not accessible by personal access token', /administration rights/, /rate limit/],
  ];
  for (const [status, headers, message, hint, notHint] of replies) {
    const registry = await github(t, (_req, res) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers }).end(JSON.stringify({ message }));
    });
    await assert.rejects(registry.createRegistrationToken(), (err) => {
      assert.ok(err instanceof GitHubApiError);
      assert.equal(err.status, status);
      assert.match(err.hint ?? '', hint, message);
      assert.doesNotMatch(err.hint ?? '', notHint, message);
      return true;
    });
  }
});

/** A stand-in GitHub on a loopback port that answers every endpoint the console uses and records each request. */
async function recordingGitHub(t: TestContext) {
  const requests: { call: string; authorization: string | undefined; userAgent: string | undefined }[] = [];
  const server = createServer((req, res) => {
    requests.push({ call: `${req.method} ${req.url}`, authorization: req.headers.authorization, userAgent: req.headers['user-agent'] });
    const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
    if (req.method === 'DELETE') return res.writeHead(204).end();
    if (req.method === 'POST') return json(201, { token: `token-for-${req.url?.split('/').at(-1)}`, expires_at: '2026-11-28T11:00:00Z' });
    return json(200, {
      total_count: 2,
      runners: [
        { id: 7, name: 'r7', os: 'Linux', status: 'online', labels: [{ name: 'self-hosted' }] },
        { id: 8, name: 'r8', os: 'Linux', status: 'offline', busy: true, labels: [{ name: 'self-hosted' }, { name: 'gpu' }], runner_group_id: 3 },
      ],
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

test('each call goes to the endpoint for the configured scope, with the current token', async (t) => {
  const { base, requests } = await recordingGitHub(t);
  // A rotated token takes effect on the next call.
  let issued = 0;
  const rotating = { getToken: async () => `ghp_token-${++issued}`, describe: () => 'classic personal access token' };
  const configured = (scope: 'repo' | 'org') =>
    createRegistry({ github: { scope, owner: 'example', repo: scope === 'repo' ? 'test' : undefined, apiBaseUrl: base, requestTimeoutMs: 2000 } } as Config, rotating);
  for (const [scope, kind, prefix, url, description] of [
    ['repo', RepoRunnerRegistry, '/repos/example/test', 'https://github.com/example/test', 'repository example/test'],
    ['org', OrgRunnerRegistry, '/orgs/example', 'https://github.com/example', 'organization example'],
  ] as const) {
    requests.length = 0;
    const registry = configured(scope);
    assert.ok(registry instanceof kind, scope);
    const runners = await registry.listRunners();
    const registration = await registry.createRegistrationToken();
    const removal = await registry.createRemoveToken();
    await registry.deleteRunner(8);
    assert.deepEqual(requests.map((r) => r.call), [
      `GET ${prefix}/actions/runners?per_page=100`,
      `POST ${prefix}/actions/runners/registration-token`,
      `POST ${prefix}/actions/runners/remove-token`,
      `DELETE ${prefix}/actions/runners/8`,
    ], scope);
    const first = issued - 3;
    assert.deepEqual(requests.map((r) => r.authorization), [0, 1, 2, 3].map((i) => `token ghp_token-${first + i}`), scope);
    assert.ok(requests.every((r) => r.userAgent?.startsWith('ci-runner-console')), scope);
    assert.deepEqual(registration, { token: 'token-for-registration-token', expiresAt: '2026-11-28T11:00:00Z' });
    assert.deepEqual(removal, { token: 'token-for-remove-token', expiresAt: '2026-11-28T11:00:00Z' });
    assert.deepEqual(runners, [
      { id: 7, name: 'r7', os: 'Linux', status: 'online', busy: false, labels: ['self-hosted'], runnerGroupId: undefined },
      { id: 8, name: 'r8', os: 'Linux', status: 'offline', busy: true, labels: ['self-hosted', 'gpu'], runnerGroupId: 3 },
    ]);
    assert.equal(registry.registrationUrl(), url);
    assert.equal(registry.describe(), description);
  }
});

test('an invalid token and an invisible target are explained', async (t) => {
  for (const [status, message, hint] of [
    [401, 'Bad credentials', /token is invalid or has expired/],
    [404, 'Not Found', /does not exist or the credential cannot see it/],
  ] as const) {
    const registry = await github(t, (_req, res) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ message }));
    });
    await assert.rejects(registry.listRunners(), (err) => {
      assert.ok(err instanceof GitHubApiError);
      assert.equal(err.status, status);
      assert.match(err.message, new RegExp(`^Listing repository runners failed: ${message}`));
      assert.match(err.hint ?? '', hint);
      return true;
    });
  }
});

test('the GitHub credential is described by its kind, never by its value', () => {
  for (const [token, kind] of [
    ['github_pat_11AAAAAAA0secret', 'fine-grained personal access token'],
    ['ghp_secret', 'classic personal access token'],
    ['gho_secret', 'OAuth token'],
    ['v1.secret', 'personal access token'],
  ] as const) {
    const credential = new PersonalAccessTokenCredential(token);
    assert.equal(credential.describe(), kind);
    assert.ok(!JSON.stringify(credential).includes('secret'), `${kind}: the token is not serialised`);
  }
  assert.throws(() => new PersonalAccessTokenCredential(''), /GitHub token is empty/);
});
