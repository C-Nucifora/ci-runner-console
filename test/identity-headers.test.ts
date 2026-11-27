import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { stripIdentityHeaders } from '../src/identity-headers.js';

test('every proxy identity header is stripped before a handler sees it, and logged', async (t) => {
  const log: string[] = [];
  const app = Fastify({ logger: { stream: { write: (line: string) => log.push(line) } } });
  stripIdentityHeaders(app);
  app.get('/headers', async (req) => Object.keys(req.headers));
  t.after(() => app.close());

  const sent = ['x-authentik-username', 'x-authentik-jwt', 'x-authentik-meta-app', 'x-authentik-meta-outpost', 'x-forwarded-user'];
  const res = await app.inject({ method: 'GET', url: '/headers', headers: Object.fromEntries(sent.map((h) => [h, 'operator'])) });
  const seen = res.json() as string[];
  for (const header of sent) assert.ok(!seen.includes(header), `${header} reached the handler`);
  assert.ok(seen.includes('host'), 'other headers are untouched');
  const warning = log.map((line) => JSON.parse(line) as { msg: string; headers?: string[] }).find((entry) => entry.headers);
  assert.deepEqual(warning?.headers?.sort(), [...sent].sort());
});
