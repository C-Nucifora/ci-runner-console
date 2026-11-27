import type { FastifyInstance } from 'fastify';

/**
 * On SIGTERM or SIGINT, stops taking requests and exits once those in flight have
 * finished, so a restart or deploy never cuts a runner operation off part-way or
 * before its audit outcome is written. Fastify answers new requests with 503 in the
 * meantime. A second signal stops the process at once, and systemd's TimeoutStopSec
 * is the backstop. Call it before the routes are registered.
 */
export function stopGracefully(app: FastifyInstance): void {
  let stopping = false;
  // A kept-alive connection would otherwise hold the shutdown open until it times out.
  app.addHook('onSend', async (_req, reply, payload) => {
    if (stopping) reply.header('connection', 'close');
    return payload;
  });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      stopping = true;
      app.log.info({ signal }, 'shutting down once requests in flight have finished');
      app.close().then(
        () => process.exit(0),
        (err: unknown) => {
          app.log.error({ err }, 'shutdown failed');
          process.exit(1);
        },
      );
    });
  }
}
