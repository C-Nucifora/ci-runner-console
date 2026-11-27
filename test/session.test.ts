import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LoginStateStore, SessionStore } from '../src/auth/session.js';

const secret = 's'.repeat(40);
const identity = { sub: 'uid', username: 'operator', email: 'operator@example.com', name: 'Operator', groups: ['ci'] };

/** `value` with the character at `at` replaced by a different one. */
const changed = (value: string, at: number) => `${value.slice(0, at)}${value[at] === 'A' ? 'B' : 'A'}${value.slice(at + 1)}`;

test('a session cookie is honoured only exactly as this server issued it', () => {
  const sessions = new SessionStore(secret, 3600);
  const cookie = sessions.create(identity);
  assert.deepEqual(sessions.get(cookie), identity);
  const [id, mac] = cookie.split('.') as [string, string];
  for (const [what, value] of [
    ['no cookie', undefined],
    ['an empty cookie', ''],
    ['the id alone', id],
    ['an empty signature', `${id}.`],
    ['an empty id', `.${mac}`],
    ['another id', `${changed(id, 3)}.${mac}`],
    ['a changed signature', `${id}.${changed(mac, 3)}`],
    ['a shortened signature', `${id}.${mac.slice(0, -1)}`],
    ['a lengthened signature', `${id}.${mac}A`],
    ['a session signed with another secret', new SessionStore('t'.repeat(40), 3600).create(identity)],
    // Correctly signed, but not issued by this process: sessions do not survive a restart.
    ['a session from before a restart', new SessionStore(secret, 3600).create(identity)],
  ] as const) {
    assert.equal(sessions.get(value), null, what);
  }
  assert.deepEqual(sessions.get(cookie), identity, 'the real session is unaffected');
});

test('a session ends at the end of its lifetime, or when it is destroyed', (t) => {
  const sessions = new SessionStore(secret, 60);
  const start = Date.now();
  const clock = t.mock.method(Date, 'now', () => start);
  const cookie = sessions.create(identity);
  clock.mock.mockImplementation(() => start + 60_000 - 1);
  assert.deepEqual(sessions.get(cookie), identity, 'valid until its last millisecond');
  clock.mock.mockImplementation(() => start + 60_000);
  assert.equal(sessions.get(cookie), null, 'expired');
  clock.mock.mockImplementation(() => start);
  assert.equal(sessions.get(cookie), null, 'an expired session stays expired if the clock goes back');

  const other = sessions.create(identity);
  for (const garbage of [undefined, '', 'no-separator', '.leading']) sessions.destroy(garbage);
  assert.deepEqual(sessions.get(other), identity, 'destroying malformed cookies touches nothing');
  sessions.destroy(other);
  assert.equal(sessions.get(other), null);
});

test('a pending sign-in opens only with its own state, unaltered, from this server, within ten minutes', (t) => {
  const start = Date.now();
  const clock = t.mock.method(Date, 'now', () => start);
  const logins = new LoginStateStore(secret);
  const data = { verifier: 'pkce-verifier-value', nonce: 'nonce-value', returnTo: '/settings?tab=audit#top' };
  const { state, sealed } = logins.create(data);
  assert.match(state, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!Buffer.from(sealed, 'base64url').toString('latin1').includes('pkce-verifier-value'), 'the verifier is not readable in the cookie');

  const second = logins.create(data);
  assert.notEqual(second.state, state);
  const foreign = new LoginStateStore('t'.repeat(40)).create(data);
  for (const [what, givenState, givenSealed] of [
    ['another sign-in\'s state', second.state, sealed],
    ['no state', undefined, sealed],
    ['no cookie', state, undefined],
    ['a truncated cookie', state, sealed.slice(0, 30)],
    ['a changed cookie', state, changed(sealed, 40)],
    ['a sign-in sealed by another server', foreign.state, foreign.sealed],
  ] as const) {
    assert.equal(logins.consume(givenState, givenSealed), null, what);
  }

  clock.mock.mockImplementation(() => start + 10 * 60_000 - 1);
  assert.deepEqual(logins.consume(state, sealed), data);
  clock.mock.mockImplementation(() => start + 10 * 60_000);
  assert.equal(logins.consume(state, sealed), null, 'expired after ten minutes');
});
