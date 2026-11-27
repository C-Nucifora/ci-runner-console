import type { FastifyInstance } from 'fastify';

/**
 * Headers a reverse proxy might use to assert an identity. This application
 * authenticates users itself over OIDC and must never read these, but it also
 * listens on a LAN port that is reachable without passing through the proxy — so
 * anyone on the LAN could otherwise set them. They are stripped on the way in,
 * before any handler can see them.
 */
const IDENTITY_HEADERS = [
  'x-forwarded-user',
  'x-forwarded-email',
  'x-forwarded-preferred-username',
  'x-forwarded-groups',
  'x-authentik-username',
  'x-authentik-email',
  'x-authentik-name',
  'x-authentik-uid',
  'x-authentik-groups',
  'x-authentik-entitlements',
  'x-remote-user',
  'remote-user',
  'x-auth-request-user',
  'x-auth-request-email',
  'x-auth-request-groups',
];

/** Authentik's outpost sends more than the names above, such as x-authentik-jwt and x-authentik-meta-*. */
const isIdentityHeader = (name: string) => IDENTITY_HEADERS.includes(name) || name.startsWith('x-authentik-');

export function stripIdentityHeaders(app: FastifyInstance): void {
  app.addHook('onRequest', async (req) => {
    // Node already lower-cases incoming header names.
    const stripped = Object.keys(req.headers).filter(isIdentityHeader);
    for (const header of stripped) delete req.headers[header];
    if (stripped.length > 0) {
      // Nothing legitimate sets these against this app. Seeing one means either a
      // misconfigured proxy or someone probing for header-trust.
      req.log.warn(
        { headers: stripped, ip: req.ip },
        'stripped proxy identity headers; this app authenticates via OIDC and never trusts them',
      );
    }
  });
}
