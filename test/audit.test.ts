import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AuditLog, audited } from '../src/audit.js';

const context = {
  identity: { sub: 'uid', username: 'operator', email: null, name: null, groups: [] },
  action: 'runner.start',
  target: 'runner',
  requestId: 'request-1',
};

test('records intent before a mutation and retains its outcome', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'console-audit-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'audit.jsonl');
  await writeFile(path, '{"truncated":');
  const log = new AuditLog(path);
  const value = await audited(log, context, async () => {
    assert.equal((await log.tail(1))[0]?.outcome, 'pending');
    return 42;
  });
  assert.equal(value, 42);
  assert.deepEqual((await log.tail()).map((entry) => entry.outcome), ['success', 'pending']);
});

test('an unwritable audit trail blocks a mutation before it runs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'console-audit-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'file');
  await writeFile(file, '');
  let ran = false;
  await assert.rejects(audited(new AuditLog(join(file, 'unavailable')), context, async () => { ran = true; }));
  assert.equal(ran, false);
});
