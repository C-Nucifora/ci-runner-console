import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { api, ApiError } from '../web/src/api.js';

/** Answers the web app's requests with `reply`, recording each one. */
function server(t: TestContext, reply: () => Response) {
  const requests: { url: string; method: string; headers: Record<string, string>; body: string | undefined; signal: AbortSignal | undefined }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: typeof init?.body === 'string' ? init.body : undefined,
      signal: init?.signal ?? undefined,
    });
    return reply();
  });
  return requests;
}

test('the web app sends each request where the server expects it', async (t) => {
  const requests = server(t, () => Response.json({ ok: true }));
  const abort = new AbortController();
  await api.inventory(abort.signal);
  await api.audit(300);
  await api.logs('build 1/x');
  await api.start('build-1');
  await api.stop('build-1');
  await api.restart('build-1');
  await api.create('build-2', ['gpu', 'linux']);
  await api.remove('build 1/x');
  await api.logout();
  assert.deepEqual(requests.map((r) => `${r.method} ${r.url}`), [
    'GET /api/inventory', 'GET /api/audit?limit=300', 'GET /api/runners/build%201%2Fx/logs',
    'POST /api/runners/build-1/start', 'POST /api/runners/build-1/stop', 'POST /api/runners/build-1/restart',
    'POST /api/runners', 'DELETE /api/runners/build%201%2Fx', 'POST /auth/logout',
  ]);
  assert.equal(requests[0]?.signal, abort.signal, 'a refresh can be cancelled');
  const create = requests[6];
  assert.deepEqual(create?.headers, { accept: 'application/json', 'content-type': 'application/json' });
  assert.deepEqual(JSON.parse(create?.body ?? ''), { name: 'build-2', labels: ['gpu', 'linux'] });
  assert.deepEqual(requests[3]?.headers, { accept: 'application/json' }, 'a request without a body does not claim one');
});

test('the web app turns each kind of failed reply into a message for the operator', async (t) => {
  for (const [what, reply, message, status, hint] of [
    ['an ended session', () => Response.json({ error: 'Not signed in' }, { status: 401 }), 'Your session expired. Sign in again.', 401, undefined],
    ['a refusal with a hint', () => Response.json({ error: 'This VM is already at its configured limit of 3 runner instances.', hint: 'Raise RUNNER_CAP' }, { status: 409 }),
      'This VM is already at its configured limit of 3 runner instances.', 409, 'Raise RUNNER_CAP'],
    ['a proxy error page', () => new Response('<html>Bad gateway</html>', { status: 502 }), 'Request failed (502)', 502, undefined],
    ['a reply without an error', () => Response.json({ detail: 'x' }, { status: 500 }), 'Request failed (500)', 500, undefined],
    ['an error that is not text', () => Response.json({ error: { code: 1 }, hint: 7 }, { status: 400 }), 'Request failed (400)', 400, undefined],
    ['an unreadable success', () => new Response('<html>login page</html>', { status: 200 }), 'The server returned an invalid response.', 200, undefined],
    ['a success that is not an object', () => new Response('null', { status: 200 }), 'The server returned an invalid response.', 200, undefined],
    ['a bare value', () => new Response('42', { status: 200 }), 'The server returned an invalid response.', 200, undefined],
  ] as const) {
    await t.test(what, async (t) => {
      server(t, reply);
      await assert.rejects(api.me(), (err) => {
        assert.ok(err instanceof ApiError);
        assert.deepEqual({ message: err.message, status: err.status, hint: err.hint }, { message, status, hint });
        return true;
      });
    });
  }
  await t.test('an empty success', async (t) => {
    server(t, () => new Response(null, { status: 204 }));
    assert.deepEqual(await api.start('build-1'), {});
  });
});
