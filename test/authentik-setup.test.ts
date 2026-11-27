import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// deploy/authentik-setup.py configures a real Authentik, so a Python unittest (stdlib
// only) runs it against an in-memory one instead, from here so that `npm test` covers it.
test('the Authentik setup script against an in-memory Authentik', () => {
  const run = spawnSync('python3', ['-I', '-B', fileURLToPath(new URL('authentik_setup_test.py', import.meta.url))], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});
