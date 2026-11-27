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

async function authApp(
  configuredBaseUrl = publicBaseUrl,
  overrides: { sessions?: SessionStore; oidc?: Partial<Pick<OidcClient, 'beginLogin' | 'completeLogin' | 'endSessionUrl'>> } = {},
) {
  const oidc = {
    beginLogin: async () => ({ url: 'https://idp.example/authorize', verifier: 'v', nonce: 'n', state: '__STATE__' }),
    completeLogin: async () => ({ sub: 'uid', username: 'operator', email: null, name: null, groups: [] }),
    endSessionUrl: async (): Promise<string | null> => null,
    ...overrides.oidc,
  };
  const app = Fastify();
  await app.register(cookie);
  registerAuthRoutes(app, {
    config: { publicBaseUrl: configuredBaseUrl, sessionTtlSeconds: 3600 } as Config,
    oidc: oidc as unknown as OidcClient,
    sessions: overrides.sessions ?? new SessionStore(secret, 3600),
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
    // Dot segments resolve away and can leave a path that starts with //.
    '%2F.%2F%2Fevil.example',
    '%2F..%2F%2Fevil.example',
    '%2Fa%2F..%2F%2Fevil.example',
    '%2F%252e%2F%2Fevil.example',
    '%2F.%2F%5Cevil.example',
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

test('signing out ends the session on the server, and only the console itself can sign you out', async (t) => {
  for (const endSession of ['https://idp.example/end-session/?client_id=client', null, 'unreachable'] as const) {
    const sessions = new SessionStore(secret, 3600);
    const app = await authApp(publicBaseUrl, {
      sessions,
      oidc: { endSessionUrl: async () => { if (endSession === 'unreachable') throw new Error('fetch failed'); return endSession; } },
    });
    t.after(() => app.close());
    const session = sessions.create({ sub: 'uid', username: 'operator', email: null, name: null, groups: [] });
    const signOut = (origin: string) => app.inject({ method: 'POST', url: '/auth/logout', cookies: { crc_session: session }, headers: { origin } });

    const crossSite = await signOut('https://evil.example');
    assert.equal(crossSite.statusCode, 403);
    assert.ok(sessions.get(session), 'a cross-origin sign-out leaves the session alone');
    assert.ok(!crossSite.cookies.some((c) => c.name === 'crc_session'), 'and does not clear its cookie');

    const res = await signOut(publicBaseUrl);
    assert.equal(res.statusCode, 200, String(endSession));
    // An identity provider that cannot be reached still lets the operator sign out here.
    assert.deepEqual(res.json(), { ok: true, endSessionUrl: endSession === 'unreachable' ? null : endSession });
    assert.equal(sessions.get(session), null, 'the session is gone on the server, not only from the browser');
    const cleared = res.cookies.find((c) => c.name === 'crc_session');
    assert.ok(cleared && cleared.value === '' && cleared.path === '/', 'the browser is told to drop the cookie');
  }
});

test('a failed sign-in is explained on a page that shows the reason as text', async (t) => {
  const markup = '<img src=x onerror=alert(1)>';
  const escaped = '&lt;img src=x onerror=alert(1)&gt;';
  const refused = await authApp(publicBaseUrl, { oidc: { completeLogin: async () => { throw new Error(`${markup} is not a member of any group permitted to use this console`); } } });
  const unreachable = await authApp(publicBaseUrl, { oidc: { beginLogin: async () => { throw new Error(`OIDC discovery failed at ${markup}: HTTP 500`); } } });
  t.after(() => Promise.all([refused.close(), unreachable.close()]));

  const rejected = await refused.inject(callbackFor(await refused.inject({ method: 'GET', url: '/auth/login' })));
  assert.equal(rejected.statusCode, 403);
  assert.ok(!rejected.cookies.some((c) => c.name === 'crc_session'), 'no session is issued');

  const start = await unreachable.inject({ method: 'GET', url: '/auth/login' });
  assert.equal(start.statusCode, 502);

  const request = callbackFor(await refused.inject({ method: 'GET', url: '/auth/login' }));
  const providerError = await refused.inject({
    ...request,
    url: `${request.url.replace('code=c', 'error=access_denied')}&error_description=${encodeURIComponent(`${markup} & "quotes"`)}`,
  });
  assert.equal(providerError.statusCode, 400);

  for (const [what, res] of [['a refused sign-in', rejected], ['an unreachable provider', start], ['a provider error', providerError]] as const) {
    assert.match(String(res.headers['content-type']), /^text\/html/, what);
    assert.ok(!res.body.includes(markup), `${what}: the reason is not markup`);
    assert.ok(res.body.includes(escaped), `${what}: the reason is shown`);
  }
  assert.ok(providerError.body.includes('&amp; &quot;quotes&quot;'));

  const noCode = callbackFor(await refused.inject({ method: 'GET', url: '/auth/login' }));
  const missing = await refused.inject({ ...noCode, url: noCode.url.replace('code=c&', '') });
  assert.equal(missing.statusCode, 400);
  assert.match(missing.body, /No authorization code returned\./);
});

test('the session and sign-in cookies are HttpOnly, SameSite=Lax, scoped, and Secure on https', async (t) => {
  for (const [configured, secure] of [['https://console.example', true], ['http://10.0.0.5:8080', false]] as const) {
    const app = await authApp(configured);
    t.after(() => app.close());
    const login = await app.inject({ method: 'GET', url: '/auth/login' });
    const binding = login.cookies.find((c) => c.name.startsWith('crc_login_'));
    assert.deepEqual(
      { httpOnly: binding?.httpOnly, sameSite: binding?.sameSite, path: binding?.path, maxAge: binding?.maxAge, secure: Boolean(binding?.secure) },
      { httpOnly: true, sameSite: 'Lax', path: '/auth/callback', maxAge: 600, secure },
      configured,
    );
    const session = (await app.inject(callbackFor(login))).cookies.find((c) => c.name === 'crc_session');
    assert.deepEqual(
      { httpOnly: session?.httpOnly, sameSite: session?.sameSite, path: session?.path, maxAge: session?.maxAge, secure: Boolean(session?.secure) },
      { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 3600, secure },
      configured,
    );
  }
});
