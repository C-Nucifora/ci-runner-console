import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { SessionStore } from '../src/auth/session.js';
import { registerSpaFallback } from '../src/spa.js';

async function spa(t: TestContext) {
  const sessions = new SessionStore('x'.repeat(40), 3600);
  const app = Fastify();
  await app.register(cookie);
  registerSpaFallback(app, { sessions, indexHtml: '<!doctype html><title>CI Runners</title>' });
  t.after(() => app.close());
  const session = sessions.create({ sub: 'uid', username: 'operator', email: null, name: null, groups: [] });
  return { app, session };
}

test('only a signed-out page navigation starts a sign-in', async (t) => {
  const { app, session } = await spa(t);
  // A browser looking for an icon or another resource gets nothing, not a new login.
  for (const dest of ['image', 'empty', 'manifest']) {
    const res = await app.inject({ method: 'GET', url: '/favicon.ico', headers: { 'sec-fetch-dest': dest } });
    assert.equal(res.statusCode, 404, dest);
    assert.equal(res.headers['cache-control'], 'no-store');
  }
  const page = await app.inject({ method: 'GET', url: '/settings?tab=audit', headers: { 'sec-fetch-dest': 'document' } });
  assert.equal(page.statusCode, 302);
  assert.equal(page.headers.location, `/auth/login?returnTo=${encodeURIComponent('/settings?tab=audit')}`);
  // Clients that send no fetch metadata, such as scripts, are still sent to sign in.
  assert.equal((await app.inject({ method: 'GET', url: '/' })).statusCode, 302);
  const signedIn = await app.inject({ method: 'GET', url: '/settings', cookies: { crc_session: session }, headers: { 'sec-fetch-dest': 'document' } });
  assert.equal(signedIn.statusCode, 200);
});

test('the console page declares an icon, so browsers do not go looking for one', () => {
  assert.match(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'), /<link rel="icon" href="data:,"/);
  assert.match(readFileSync(new URL('../src/routes/auth.ts', import.meta.url), 'utf8'), /<title>Sign-in failed<\/title><link rel="icon" href="data:,">/);
});
