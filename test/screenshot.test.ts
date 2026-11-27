import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// deploy/screenshot.py drives a real browser, so only its cookie setup is checked,
// by a Python unittest (stdlib only) run from here so that `npm test` covers it.
test('the screenshot tool gives the browser a session cookie it will send', () => {
  const run = spawnSync('python3', ['-I', '-B', fileURLToPath(new URL('screenshot_test.py', import.meta.url))], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});
