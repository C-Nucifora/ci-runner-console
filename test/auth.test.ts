import assert from 'node:assert/strict';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import type { OidcClient } from '../src/auth/oidc.js';
import { LoginStateStore, SessionStore } from '../src/auth/session.js';
import type { Config } from '../src/config.js';
import { registerAuthRoutes } from '../src/routes/auth.js';

const publicBaseUrl = 'https://console.example';

async function authApp() {
  const oidc = {
    beginLogin: async () => ({ url: 'https://idp.example/authorize', verifier: 'v', nonce: 'n', state: '__STATE__' }),
    completeLogin: async () => ({ sub: 'uid', username: 'operator', email: null, name: null, groups: [] }),
    endSessionUrl: async () => null,
  };
  const app = Fastify();
  await app.register(cookie);
  registerAuthRoutes(app, {
    config: { publicBaseUrl, sessionTtlSeconds: 3600 } as Config,
    oidc: oidc as unknown as OidcClient,
    sessions: new SessionStore('x'.repeat(40), 3600),
    loginStates: new LoginStateStore(),
  });
  return app;
}

/** Runs a full sign-in with the given (already percent-encoded) returnTo value. */
async function signIn(app: Awaited<ReturnType<typeof authApp>>, returnTo: string) {
  const login = await app.inject({ method: 'GET', url: `/auth/login?returnTo=${returnTo}` });
  assert.equal(login.statusCode, 302);
  const state = login.cookies.find((c) => c.name === 'crc_login')?.value;
  assert.ok(state, 'login sets the crc_login cookie');
  return app.inject({
    method: 'GET',
    url: `/auth/callback?code=c&state=${encodeURIComponent(state)}`,
    cookies: { crc_login: state },
  });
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
