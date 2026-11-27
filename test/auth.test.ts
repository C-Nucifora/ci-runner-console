import assert from 'node:assert/strict';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import type { OidcClient } from '../src/auth/oidc.js';
import { LoginStateStore, SessionStore } from '../src/auth/session.js';
import type { Config } from '../src/config.js';
import { registerAuthRoutes } from '../src/routes/auth.js';

const publicBaseUrl = 'https://console.example';
const secret = 'x'.repeat(40);

async function authApp(configuredBaseUrl = publicBaseUrl) {
  const oidc = {
    beginLogin: async () => ({ url: 'https://idp.example/authorize', verifier: 'v', nonce: 'n', state: '__STATE__' }),
    completeLogin: async () => ({ sub: 'uid', username: 'operator', email: null, name: null, groups: [] }),
    endSessionUrl: async () => null,
  };
  const app = Fastify();
  await app.register(cookie);
  registerAuthRoutes(app, {
    config: { publicBaseUrl: configuredBaseUrl, sessionTtlSeconds: 3600 } as Config,
    oidc: oidc as unknown as OidcClient,
    sessions: new SessionStore(secret, 3600),
    loginStates: new LoginStateStore(secret),
  });
  return app;
}

type App = Awaited<ReturnType<typeof authApp>>;
type Response = Awaited<ReturnType<App['inject']>>;

/** The callback a browser would make after the identity provider sent it back. */
function callbackFor(login: Response) {
  assert.equal(login.statusCode, 302);
  const state = new URL(String(login.headers.location)).searchParams.get('state');
  const binding = login.cookies.find((c) => c.name.startsWith('crc_login'));
  assert.ok(state && binding, 'login hands out a state and its browser binding');
  return {
    method: 'GET' as const,
    url: `/auth/callback?code=c&state=${encodeURIComponent(state)}`,
    cookies: { [binding.name]: binding.value },
  };
}

/** Runs a full sign-in with the given (already percent-encoded) returnTo value. */
async function signIn(app: App, returnTo: string) {
  const login = await app.inject({ method: 'GET', url: `/auth/login?returnTo=${returnTo}` });
  return app.inject(callbackFor(login));
}

test('sign-in only ever returns to a path on the console origin', async (t) => {
  const app = await authApp();
  t.after(() => app.close());
  for (const returnTo of [
    '%2F%09%2Fevil.example',
    '%2F%0A%2Fevil.example',
    '%2F%0D%2Fx',
    '%2F%00x',
    '%2F%E2%80%A8',
    '%2F%7F',
    '%2F%2Fevil.example',
    '%2F%5Cevil.example',
    'https%3A%2F%2Fevil.example',
  ]) {
    const callback = await signIn(app, returnTo);
    assert.equal(callback.statusCode, 302, `callback for ${returnTo}`);
    assert.ok(callback.cookies.some((c) => c.name === 'crc_session'), `session issued for ${returnTo}`);
    const location = String(callback.headers.location);
    assert.equal(new URL(location, publicBaseUrl).origin, publicBaseUrl, `${returnTo} -> ${JSON.stringify(location)}`);
  }
});

test('sign-in returns to the requested page', async (t) => {
  const app = await authApp();
  t.after(() => app.close());
  const callback = await signIn(app, encodeURIComponent('/settings?tab=audit'));
  assert.equal(callback.headers.location, '/settings?tab=audit');
});

test('pending sign-ins are held by the browser, not in server memory', async (t) => {
  // An unauthenticated /auth/login must not be able to grow the heap. A login
  // started on one process completing on another proves nothing was kept.
  const before = await authApp();
  const after = await authApp();
  t.after(() => Promise.all([before.close(), after.close()]));
  const login = await before.inject({ method: 'GET', url: '/auth/login?returnTo=%2Fsettings' });
  const callback = await after.inject(callbackFor(login));
  assert.equal(callback.statusCode, 302);
  assert.equal(callback.headers.location, '/settings');
  assert.ok(callback.cookies.some((c) => c.name === 'crc_session'));
});

test('a tampered or mismatched login binding is refused', async (t) => {
  const app = await authApp();
  t.after(() => app.close());
  const first = callbackFor(await app.inject({ method: 'GET', url: '/auth/login' }));
  const second = callbackFor(await app.inject({ method: 'GET', url: '/auth/login' }));
  const [name, value] = Object.entries(first.cookies)[0]!;
  const tampered = value.slice(0, 10) + (value[10] === 'A' ? 'B' : 'A') + value.slice(11);
  assert.equal((await app.inject({ ...first, cookies: { [name]: tampered } })).statusCode, 400);
  assert.equal((await app.inject({ ...first, cookies: second.cookies })).statusCode, 400);
  assert.equal((await app.inject({ ...first, cookies: {} })).statusCode, 400);
  assert.equal((await app.inject(first)).statusCode, 302);
});

test('a login older than ten minutes is refused', async (t) => {
  const app = await authApp();
  t.after(() => app.close());
  const request = callbackFor(await app.inject({ method: 'GET', url: '/auth/login' }));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 10 * 60 * 1000 + 1);
  assert.equal((await app.inject(request)).statusCode, 400);
});

test('an over-long return path falls back to the dashboard', async (t) => {
  const app = await authApp();
  t.after(() => app.close());
  const longest = `/${'a'.repeat(2047)}`;
  const login = await app.inject({ method: 'GET', url: `/auth/login?returnTo=${encodeURIComponent(longest)}` });
  const binding = [login.headers['set-cookie']].flat().find((c) => c?.startsWith('crc_login'));
  // Browsers drop a cookie over 4096 bytes, which would break the sign-in.
  assert.ok(binding && binding.length < 4096, `login cookie is ${binding?.length} bytes`);
  assert.equal((await app.inject(callbackFor(login))).headers.location, longest);
  assert.equal((await signIn(app, encodeURIComponent(`/${'a'.repeat(2048)}`))).headers.location, '/');
});

test('identity provider errors are shown only for this browser\'s own sign-in', async (t) => {
  const app = await authApp();
  t.after(() => app.close());
  const forged = await app.inject({
    method: 'GET',
    url: '/auth/callback?error=access_denied&error_description=Re-verify%20your%20account%20at%20sso-verify.example',
  });
  assert.equal(forged.statusCode, 400);
  assert.doesNotMatch(forged.body, /sso-verify/);

  const request = callbackFor(await app.inject({ method: 'GET', url: '/auth/login' }));
  const refused = await app.inject({
    ...request,
    url: `${request.url.replace('code=c', 'error=access_denied')}&error_description=Policy%20denied%20access`,
  });
  assert.equal(refused.statusCode, 400);
  assert.match(refused.body, /Policy denied access/);
  const binding = refused.cookies.find((c) => c.name.startsWith('crc_login'));
  assert.ok(binding && binding.value === '', 'the used login binding is cleared');
});

test('sign-ins started in several tabs of one browser all complete', async (t) => {
  const app = await authApp();
  t.after(() => app.close());
  for (const order of [[0, 1], [1, 0]]) {
    // One browser, so every login's binding lands in the same cookie jar.
    const jar = new Map<string, string>();
    const keep = (res: Response) => {
      for (const c of res.cookies) {
        if (c.value === '') jar.delete(c.name);
        else jar.set(c.name, c.value);
      }
    };
    const tabs: { returnTo: string; url: string }[] = [];
    for (const returnTo of ['/', '/settings']) {
      const login = await app.inject({ method: 'GET', url: `/auth/login?returnTo=${encodeURIComponent(returnTo)}` });
      keep(login);
      tabs.push({ returnTo, url: callbackFor(login).url });
    }
    for (const i of order) {
      const { returnTo, url } = tabs[i]!;
      const callback = await app.inject({ method: 'GET', url, cookies: Object.fromEntries(jar) });
      keep(callback);
      assert.equal(callback.statusCode, 302, `tab ${i} of order ${order}: ${callback.body}`);
      assert.equal(callback.headers.location, returnTo);
    }
    assert.deepEqual([...jar.keys()], ['crc_session'], 'each binding is cleared once used');
  }
  // A state that could not be a cookie name is refused, not turned into a 500.
  const malformed = await app.inject({ method: 'GET', url: '/auth/callback?code=c&state=a%3Bb%3D%2C%20c' });
  assert.equal(malformed.statusCode, 400);
});

test('a differently spelled PUBLIC_BASE_URL keeps cookies Secure and sign-out working', async (t) => {
  for (const configured of ['HTTPS://console.example', 'https://Console.Example:443']) {
    const app = await authApp(configured);
    t.after(() => app.close());
    const login = await app.inject({ method: 'GET', url: '/auth/login' });
    assert.equal(login.cookies.find((c) => c.name.startsWith('crc_login'))?.secure, true, `${configured}: login binding`);
    const callback = await app.inject(callbackFor(login));
    assert.equal(callback.cookies.find((c) => c.name === 'crc_session')?.secure, true, `${configured}: session`);
    const logout = await app.inject({ method: 'POST', url: '/auth/logout', headers: { origin: publicBaseUrl } });
    assert.equal(logout.statusCode, 200, `${configured}: sign-out`);
  }
});
