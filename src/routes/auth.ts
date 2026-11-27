import type { FastifyInstance } from 'fastify';
import type { OidcClient } from '../auth/oidc.js';
import type { LoginStateStore, SessionStore } from '../auth/session.js';
import type { Config } from '../config.js';

export const SESSION_COOKIE = 'crc_session';
/**
 * Each pending sign-in has its own binding cookie, named after its state, so that
 * sign-ins started in several tabs of one browser do not replace each other.
 */
const loginCookie = (state: string) => `crc_login_${state.slice(0, 16)}`;
/** The shape of a state this server issues; nothing else may become a cookie name. */
const LOGIN_STATE = /^[A-Za-z0-9_-]{16,}$/;
/**
 * The return path travels inside the sealed login cookie, and browsers drop a
 * cookie over 4096 bytes, which would fail the sign-in. A longer path falls back
 * to the dashboard; the console's own links are far shorter.
 */
const MAX_RETURN_TO = 2048;

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: {
    config: Config;
    oidc: OidcClient;
    sessions: SessionStore;
    loginStates: LoginStateStore;
  },
) {
  const { config, oidc, sessions, loginStates } = deps;
  // Parsed, as a browser would: `HTTPS://Host:443` is the origin https://host.
  const publicOrigin = new URL(config.publicBaseUrl).origin;
  const secureCookie = new URL(config.publicBaseUrl).protocol === 'https:';

  app.get('/auth/login', async (req, reply) => {
    const query = req.query as { returnTo?: string };
    // Only ever redirect to a path on this origin. An absolute URL here would make
    // the login endpoint an open redirect.
    const target = sameOriginPath(query.returnTo, config.publicBaseUrl);
    const returnTo = target.length <= MAX_RETURN_TO ? target : '/';

    try {
      const begun = await oidc.beginLogin();
      const { state, sealed } = loginStates.create({
        verifier: begun.verifier,
        nonce: begun.nonce,
        returnTo,
      });
      const url = new URL(begun.url);
      url.searchParams.set('state', state);
      return reply.setCookie(loginCookie(state), sealed, {
        path: '/auth/callback', httpOnly: true, sameSite: 'lax', secure: secureCookie, maxAge: 600,
      }).redirect(url.toString());
    } catch (err) {
      req.log.error({ err }, 'failed to start OIDC login');
      return reply.code(502).type('text/html').send(loginErrorPage(err));
    }
  });

  app.get('/auth/callback', async (req, reply) => {
    const query = req.query as { code?: string; state?: string; error?: string; error_description?: string };

    // The sealed cookie binds the login to the browser that started it.
    const state = typeof query.state === 'string' && LOGIN_STATE.test(query.state) ? query.state : undefined;
    const pending = state ? loginStates.consume(state, req.cookies[loginCookie(state)]) : null;
    if (state && pending) reply.clearCookie(loginCookie(state), { path: '/auth/callback' });
    if (!pending) {
      // Covers a replayed callback, an expired login, and a CSRF attempt alike.
      return reply
        .code(400)
        .type('text/html')
        .send(loginErrorPage(new Error('This login link has expired or was already used.')));
    }
    // Checked only now: anyone can link here with error text of their choosing, but
    // only the identity provider can answer this browser's own pending sign-in.
    if (query.error) {
      return reply
        .code(400)
        .type('text/html')
        .send(loginErrorPage(new Error(query.error_description || query.error)));
    }
    if (!query.code) {
      return reply.code(400).type('text/html').send(loginErrorPage(new Error('No authorization code returned.')));
    }

    try {
      const identity = await oidc.completeLogin(query.code, pending.verifier, pending.nonce);
      const cookie = sessions.create(identity);
      req.log.info({ user: identity.username, groups: identity.groups }, 'sign-in');
      return reply
        .setCookie(SESSION_COOKIE, cookie, {
          path: '/',
          httpOnly: true,
          sameSite: 'lax',
          secure: secureCookie,
          maxAge: config.sessionTtlSeconds,
        })
        .redirect(pending.returnTo);
    } catch (err) {
      req.log.warn({ err }, 'OIDC login rejected');
      return reply.code(403).type('text/html').send(loginErrorPage(err));
    }
  });

  app.post('/auth/logout', async (req, reply) => {
    if (req.headers.origin && req.headers.origin !== publicOrigin) {
      return reply.code(403).send({ error: 'Cross-origin request refused' });
    }
    const cookie = req.cookies[SESSION_COOKIE];
    sessions.destroy(cookie);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    const end = await oidc.endSessionUrl(config.publicBaseUrl).catch(() => null);
    return reply.send({ ok: true, endSessionUrl: end });
  });
}

/**
 * Resolves `value` the way a browser resolves a Location header and keeps it only
 * if it stays on this origin. Browsers drop tabs and newlines and read `\` as `/`
 * before resolving, so `/<TAB>/evil.example` is really `//evil.example`; checking
 * the raw string is not enough. The serialised result is plain ASCII, so it is
 * also always a valid header value.
 */
function sameOriginPath(value: unknown, publicBaseUrl: string): string {
  if (typeof value !== 'string' || !value.startsWith('/')) return '/';
  try {
    const base = new URL(publicBaseUrl);
    const url = new URL(value, base);
    const path = `${url.pathname}${url.search}${url.hash}`;
    // Dot segments can leave a path that starts with `//` (`/.//evil.example`), which a
    // browser reads as another host, so the path must resolve back to this same URL.
    if (url.origin === base.origin && new URL(path, base).href === url.href) return path;
  } catch {
    /* not a URL at all */
  }
  return '/';
}

function loginErrorPage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const escaped = message.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
  return `<!doctype html><html><head><meta charset="utf-8"><title>Sign-in failed</title><link rel="icon" href="data:,">
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:34rem;margin:12vh auto;padding:0 1.5rem;color:#1a1a1a}
h1{font-size:1.4rem}code{background:#f4f4f5;padding:.15rem .4rem;border-radius:4px}
a{color:#2563eb}</style></head><body>
<h1>Sign-in failed</h1><p>${escaped}</p><p><a href="/auth/login">Try again</a></p></body></html>`;
}
