import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT, UnsecuredJWT } from 'jose';
import { OidcClient, OidcError } from '../src/auth/oidc.js';

// Authentik advertises its per-provider issuer with a trailing slash.
const advertised = 'https://idp.example/application/o/ci-runners/';
const keys = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };

/** A stand-in identity provider; `tokenIssuer` is the `iss` it puts in ID tokens. */
function provider(
  t: TestContext,
  opts: {
    issuer?: string;
    tokenIssuer?: string;
    hangAt?: string;
    /** Fields to add to or replace in the discovery document; undefined removes one. */
    discovery?: Record<string, unknown>;
    /** Changes to the ID token: claims to add or replace (undefined removes one), and its signing. */
    idToken?: { claims?: Record<string, unknown>; audience?: string; expires?: string | number; key?: typeof keys.privateKey };
    /** Replaces the token endpoint's reply. */
    tokenReply?: (nonce: string) => Response | Promise<Response>;
  } = {},
) {
  let nonce = '';
  const tokenRequests: { headers: Headers; body: URLSearchParams }[] = [];
  const without = (fields: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const json = (body: unknown) => Response.json(body);
    if (url === opts.hangAt) {
      // Never answers; only the caller's own deadline can end the request. The timer
      // stands in for the open socket that keeps a real server's event loop running.
      return new Promise<Response>((_resolve, reject) => {
        const socket = setTimeout(() => undefined, 5000);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(socket);
          reject(init.signal?.reason);
        });
      });
    }
    if (url === `${advertised}.well-known/openid-configuration`) {
      return json(without({
        issuer: opts.issuer ?? advertised,
        authorization_endpoint: 'https://idp.example/authorize',
        token_endpoint: 'https://idp.example/token',
        jwks_uri: 'https://idp.example/jwks',
        ...opts.discovery,
      }));
    }
    if (url === 'https://idp.example/jwks') return json({ keys: [jwk] });
    if (url === 'https://idp.example/token') {
      tokenRequests.push({ headers: new Headers(init?.headers), body: new URLSearchParams(String(init?.body)) });
      if (opts.tokenReply) return opts.tokenReply(nonce);
      const idToken = await new SignJWT(without({ sub: 'uid', nonce, preferred_username: 'operator', groups: [], ...opts.idToken?.claims }))
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(opts.tokenIssuer ?? opts.issuer ?? advertised)
        .setAudience(opts.idToken?.audience ?? 'client')
        .setIssuedAt()
        .setExpirationTime(opts.idToken?.expires ?? '5m')
        .sign(opts.idToken?.key ?? keys.privateKey);
      return json({ id_token: idToken });
    }
    return new Response('not found', { status: 404 });
  });
  return {
    tokenRequests,
    /** The client as the console builds it. */
    client(issuer = advertised, settings: { allowedGroups?: string[]; clientSecret?: string } = {}) {
      return new OidcClient(
        { issuer, clientId: 'client', clientSecret: settings.clientSecret ?? 'secret', allowedGroups: settings.allowedGroups ?? [], requestTimeoutMs: 200 },
        'https://console.example/auth/callback',
      );
    },
    async signIn(issuer: string, settings: { allowedGroups?: string[]; clientSecret?: string } = {}) {
      return (await this.complete(this.client(issuer, settings))).identity;
    },
    /** A whole sign-in with `client`, as the browser would carry it through the provider. */
    async complete(client: OidcClient) {
      const begun = await client.beginLogin();
      nonce = begun.nonce;
      return { begun, identity: await client.completeLogin('code', begun.verifier, begun.nonce) };
    },
  };
}

test('sign-in works whether or not OIDC_ISSUER ends in a slash', async (t) => {
  const idp = provider(t);
  assert.equal((await idp.signIn(advertised)).username, 'operator');
  assert.equal((await idp.signIn(advertised.replace(/\/$/, ''))).username, 'operator');
});

test('a provider advertising a different issuer is refused', async (t) => {
  const idp = provider(t, { issuer: 'https://other.example/application/o/ci-runners/' });
  await assert.rejects(idp.signIn(advertised), OidcError);
});

test('an ID token from an issuer other than the advertised one is refused', async (t) => {
  const idp = provider(t, { tokenIssuer: 'https://other.example/application/o/ci-runners/' });
  await assert.rejects(idp.signIn(advertised), /unexpected "iss" claim value/);
});

test('an ID token must carry exactly the advertised issuer', async (t) => {
  const idp = provider(t, { tokenIssuer: advertised.replace(/\/$/, '') });
  await assert.rejects(idp.signIn(advertised.replace(/\/$/, '')), /unexpected "iss" claim value/);
});

test('a hung identity provider fails the sign-in at the deadline', { timeout: 10_000 }, async (t) => {
  for (const hangAt of [`${advertised}.well-known/openid-configuration`, 'https://idp.example/token']) {
    await t.test(hangAt, async (t) => {
      const idp = provider(t, { hangAt });
      await assert.rejects(idp.signIn(advertised), (err) => err instanceof OidcError && /did not respond within 200 ms/.test(err.message));
    });
  }
});

test('an ID token that was not issued for this sign-in is refused', async (t) => {
  const otherKeys = await generateKeyPair('RS256');
  for (const [what, idToken, reason] of [
    ['issued to another client', { audience: 'another-client' }, /unexpected "aud" claim value/],
    ['issued for another sign-in', { claims: { nonce: 'replayed-nonce' } }, /nonce did not match/],
    ['carrying no nonce', { claims: { nonce: undefined } }, /nonce did not match/],
    ['already expired', { expires: Math.floor(Date.now() / 1000) - 60 }, /"exp" claim timestamp check failed/],
    ['signed with another key', { key: otherKeys.privateKey }, /signature verification failed/],
    ['naming no subject', { claims: { sub: undefined } }, /missing required "sub" claim|missing a subject/],
  ] as const) {
    await t.test(what, async (t) => {
      const idp = provider(t, { idToken });
      await assert.rejects(idp.signIn(advertised), reason);
    });
  }
});

test('an unsigned or symmetrically signed ID token is refused', async (t) => {
  const claims = (nonce: string) => ({ sub: 'uid', nonce, preferred_username: 'operator', groups: [] });
  for (const [what, reply] of [
    ['unsigned', (nonce: string) => new UnsecuredJWT(claims(nonce)).setIssuer(advertised).setAudience('client').setIssuedAt().setExpirationTime('5m').encode()],
    ['signed with a shared secret', (nonce: string) => new SignJWT(claims(nonce)).setProtectedHeader({ alg: 'HS256', kid: 'k1' }).setIssuer(advertised)
      .setAudience('client').setIssuedAt().setExpirationTime('5m').sign(new TextEncoder().encode('secret'.repeat(8)))],
  ] as const) {
    await t.test(what, async (t) => {
      const idp = provider(t, { tokenReply: async (nonce) => Response.json({ id_token: await reply(nonce) }) });
      await assert.rejects(idp.signIn(advertised), (err) => err instanceof Error && 'code' in err && /^ERR_J/.test(String(err.code)));
    });
  }
});

test('only members of a permitted group may sign in, when groups are configured', async (t) => {
  for (const [groups, allowedGroups, expected] of [
    [['ops'], ['ci-admins'], null],
    [[], ['ci-admins'], null],
    // A single string is not a list of groups.
    ['ci-admins', ['ci-admins'], null],
    [undefined, ['ci-admins'], null],
    [['ops', 'ci-admins'], ['ci-admins'], ['ops', 'ci-admins']],
    [['ops'], ['ci-admins', 'ops'], ['ops']],
    [[7, 'ci-admins', null], ['ci-admins'], ['ci-admins']],
    [['anyone'], [], ['anyone']],
    [undefined, [], []],
  ] as const) {
    await t.test(`${JSON.stringify(groups)} against ${JSON.stringify(allowedGroups)}`, async (t) => {
      const idp = provider(t, { idToken: { claims: { groups } } });
      const signIn = idp.signIn(advertised, { allowedGroups: [...allowedGroups] });
      if (expected === null) {
        await assert.rejects(signIn, (err) => err instanceof OidcError && err.message === 'operator is not a member of any group permitted to use this console');
      } else {
        assert.deepEqual((await signIn).groups, expected);
      }
    });
  }
});

test('the operator is named by preferred username, else email, else subject', async (t) => {
  for (const [claims, expected] of [
    [{ preferred_username: 'alice', email: 'alice@example.com', name: 'Alice A' }, { username: 'alice', email: 'alice@example.com', name: 'Alice A' }],
    [{ preferred_username: undefined, email: 'bob@example.com' }, { username: 'bob@example.com', email: 'bob@example.com', name: null }],
    [{ preferred_username: undefined }, { username: 'uid', email: null, name: null }],
    [{ preferred_username: 42, email: ['x@example.com'], name: { given: 'x' } }, { username: 'uid', email: null, name: null }],
  ] as const) {
    await t.test(JSON.stringify(claims), async (t) => {
      const idp = provider(t, { idToken: { claims } });
      assert.deepEqual(await idp.signIn(advertised), { sub: 'uid', groups: [], ...expected });
    });
  }
});

test('the sign-in uses PKCE, a fresh nonce, and the client credentials the provider expects', async (t) => {
  const idp = provider(t);
  const client = idp.client(advertised, { clientSecret: 'p@ss:w/rd+%' });
  const { begun, identity } = await idp.complete(client);
  assert.equal(identity.username, 'operator');
  const url = new URL(begun.url);
  assert.equal(`${url.origin}${url.pathname}`, 'https://idp.example/authorize');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    response_type: 'code', client_id: 'client', redirect_uri: 'https://console.example/auth/callback',
    scope: 'openid profile email', code_challenge: createHash('sha256').update(begun.verifier).digest('base64url'),
    code_challenge_method: 'S256', nonce: begun.nonce, state: '__STATE__',
  });
  const [request] = idp.tokenRequests;
  assert.equal(request?.headers.get('content-type'), 'application/x-www-form-urlencoded');
  // RFC 6749 section 2.3.1: each part form-encoded before the Basic encoding.
  assert.equal(request?.headers.get('authorization'), `Basic ${Buffer.from('client:p%40ss%3Aw%2Frd%2B%25').toString('base64')}`);
  assert.deepEqual(Object.fromEntries(request?.body ?? []), {
    grant_type: 'authorization_code', code: 'code', redirect_uri: 'https://console.example/auth/callback',
    client_id: 'client', code_verifier: begun.verifier,
  });
  const again = await client.beginLogin();
  assert.notEqual(again.verifier, begun.verifier);
  assert.notEqual(again.nonce, begun.nonce);
});

test('a failed token exchange is reported without what the provider sent back', async (t) => {
  await t.test('an error status', async (t) => {
    const idp = provider(t, {
      tokenReply: () => Response.json({ error: 'invalid_grant', error_description: 'code c0de-abc123 was already used' }, { status: 400 }),
    });
    await assert.rejects(idp.signIn(advertised), (err) => err instanceof OidcError && err.message === 'Token exchange failed: HTTP 400');
  });
  await t.test('no ID token', async (t) => {
    const idp = provider(t, { tokenReply: () => Response.json({ access_token: 'opaque', token_type: 'Bearer' }) });
    await assert.rejects(idp.signIn(advertised), (err) => err instanceof OidcError && err.message === 'Token response contained no id_token');
  });
});

test('a discovery document the console cannot use is refused, naming what is wrong', async (t) => {
  for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
    await t.test(`no ${field}`, async (t) => {
      const idp = provider(t, { discovery: { [field]: undefined } });
      await assert.rejects(idp.signIn(advertised), (err) => err instanceof OidcError && err.message === `OIDC discovery document is missing ${field}`);
    });
  }
  await t.test('no document at all', async (t) => {
    const idp = provider(t);
    await assert.rejects(
      idp.signIn('https://idp.example/application/o/elsewhere/'),
      (err) => err instanceof OidcError && err.message === 'OIDC discovery failed at https://idp.example/application/o/elsewhere/.well-known/openid-configuration: HTTP 404',
    );
  });
});

test('sign-out sends the browser to the provider\'s end-session endpoint when it has one', async (t) => {
  await t.test('with one', async (t) => {
    const idp = provider(t, { discovery: { end_session_endpoint: 'https://idp.example/application/o/ci-runners/end-session/' } });
    const url = new URL((await idp.client().endSessionUrl('https://console.example')) ?? '');
    assert.equal(`${url.origin}${url.pathname}`, 'https://idp.example/application/o/ci-runners/end-session/');
    assert.deepEqual(Object.fromEntries(url.searchParams), { post_logout_redirect_uri: 'https://console.example', client_id: 'client' });
  });
  await t.test('without one', async (t) => {
    const idp = provider(t);
    assert.equal(await idp.client().endSessionUrl('https://console.example'), null);
  });
});
