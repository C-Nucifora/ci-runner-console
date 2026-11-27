import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { OidcClient, OidcError } from '../src/auth/oidc.js';

// Authentik advertises its per-provider issuer with a trailing slash.
const advertised = 'https://idp.example/application/o/ci-runners/';
const keys = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };

/** A stand-in identity provider; `tokenIssuer` is the `iss` it puts in ID tokens. */
function provider(t: TestContext, opts: { issuer?: string; tokenIssuer?: string; hangAt?: string } = {}) {
  let nonce = '';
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
      return json({
        issuer: opts.issuer ?? advertised,
        authorization_endpoint: 'https://idp.example/authorize',
        token_endpoint: 'https://idp.example/token',
        jwks_uri: 'https://idp.example/jwks',
      });
    }
    if (url === 'https://idp.example/jwks') return json({ keys: [jwk] });
    if (url === 'https://idp.example/token') {
      const idToken = await new SignJWT({ nonce, preferred_username: 'operator', groups: [] })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(opts.tokenIssuer ?? opts.issuer ?? advertised)
        .setSubject('uid')
        .setAudience('client')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(keys.privateKey);
      return json({ id_token: idToken });
    }
    return new Response('not found', { status: 404 });
  });
  return {
    async signIn(issuer: string) {
      const client = new OidcClient(
        { issuer, clientId: 'client', clientSecret: 'secret', allowedGroups: [], requestTimeoutMs: 200 },
        'https://console.example/auth/callback',
      );
      const begun = await client.beginLogin();
      nonce = begun.nonce;
      return client.completeLogin('code', begun.verifier, begun.nonce);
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
