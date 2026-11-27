import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// deploy/e2e-check.py acts on a real deployment, so its checks are exercised against
// canned console replies by a Python unittest (stdlib only), run from here so that
// `npm test` covers it.
test('the e2e acceptance checks fail when what they check is not so', () => {
  const run = spawnSync('python3', ['-I', '-B', fileURLToPath(new URL('e2e_check_test.py', import.meta.url))], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});
