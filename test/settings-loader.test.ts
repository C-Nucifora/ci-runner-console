import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadSettings } from '../web/src/settingsLoader.js';

/** The Settings page's three requests, each answering or failing as given. */
function api(failing: Partial<Record<'settings' | 'audit' | 'health', string>> = {}) {
  const calls: string[] = [];
  const answer = async <T>(part: 'settings' | 'audit' | 'health', value: T) => {
    calls.push(part);
    const reason = failing[part];
    if (reason) throw new Error(reason);
    return value;
  };
  return {
    calls,
    settings: () => answer('settings', { groups: ['Runner VM'] }),
    audit: (_limit: number) => answer('audit', { entries: ['runner.start'] }),
    health: () => answer('health', { checks: ['runner-vm'] }),
  };
}

test('an unreadable audit log hides neither the configuration nor the health checks', async () => {
  const requests = api({ audit: 'The audit log cannot be read (EACCES).' });
  const loaded = await loadSettings(requests, true);
  assert.deepEqual(requests.calls.sort(), ['audit', 'health', 'settings']);
  assert.deepEqual(loaded.groups, ['Runner VM']);
  assert.deepEqual(loaded.checks, ['runner-vm']);
  assert.equal(loaded.entries, undefined);
  assert.deepEqual(loaded.errors, ['Audit log: The audit log cannot be read (EACCES).']);
});

test('a failed health probe is reported as such, and a shared cause only once', async () => {
  const probeFailed = await loadSettings(api({ health: 'Request failed (502)' }), true);
  assert.equal(probeFailed.checks, undefined);
  assert.deepEqual(probeFailed.groups, ['Runner VM']);
  assert.deepEqual(probeFailed.errors, ['Health checks: Request failed (502)']);

  const expired = 'Your session expired. Sign in again.';
  const signedOut = await loadSettings(api({ settings: expired, audit: expired, health: expired }), true);
  assert.deepEqual(signedOut.errors, [expired]);

  const noProbe = api();
  assert.deepEqual((await loadSettings(noProbe, false)).errors, []);
  assert.ok(!noProbe.calls.includes('health'));
});
