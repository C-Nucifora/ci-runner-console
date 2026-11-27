import type { FastifyInstance } from 'fastify';
import type { SessionStore } from './auth/session.js';
import { SESSION_COOKIE } from './routes/auth.js';

/** Everything else is the single-page app, and the app itself is behind sign-in. */
export function registerSpaFallback(app: FastifyInstance, deps: { sessions: SessionStore; indexHtml: string }): void {
  const { sessions, indexHtml } = deps;
  app.setNotFoundHandler(async (req, reply) => {
    if (req.url.startsWith('/api/')) {
      return reply.code(404).send({ error: 'Not found' });
    }
    // A missing asset must 404, never fall through to the SPA. Assets are served
    // with a one-year immutable cache, so answering one with HTML would let a CDN
    // pin that HTML against a script URL for a year and break the app for everyone.
    if (req.url.startsWith('/assets/')) {
      return reply.code(404).type('text/plain').header('cache-control', 'no-store').send('Not found');
    }
    if (!sessions.get(req.cookies[SESSION_COOKIE])) {
      // Only a page navigation starts a sign-in. A browser fetching an icon or another
      // resource for a signed-out page would otherwise begin a stray login each time.
      const dest = req.headers['sec-fetch-dest'];
      if (dest && dest !== 'document') {
        return reply.code(404).type('text/plain').header('cache-control', 'no-store').send('Not found');
      }
      const returnTo = req.url.startsWith('/') ? req.url : '/';
      return reply
        .header('cache-control', 'no-store')
        .redirect(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
    }
    // The shell references hashed asset URLs, so it must never be cached itself.
    return reply.type('text/html').header('cache-control', 'no-store').send(indexHtml);
  });
}
