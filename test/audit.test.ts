import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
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

test('a failed mutation records why it failed', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'console-audit-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = new AuditLog(join(dir, 'audit.jsonl'));
  const failure = new Error('runner cap reached (3/3)');
  await assert.rejects(audited(log, context, async () => { throw failure; }), (err) => err === failure);
  const [last, intent] = await log.tail(2);
  assert.equal(intent?.outcome, 'pending');
  assert.equal(intent?.error, undefined);
  assert.equal(last?.outcome, 'failure');
  assert.equal(last?.error, 'runner cap reached (3/3)');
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

test('an outcome that cannot be written goes to the journal, and the operation\'s own result stands', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'console-audit-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journal = t.mock.method(console, 'error', () => undefined);
  // The file becomes unusable while the operation runs, as on a disk that fills or goes read-only.
  const breaks = (path: string) => async () => {
    await rm(path);
    await mkdir(path);
  };

  const succeeded = join(dir, 'succeeded.jsonl');
  assert.equal(await audited(new AuditLog(succeeded), context, async () => { await breaks(succeeded)(); return 42; }), 42);
  const failed = join(dir, 'failed.jsonl');
  const failure = new Error('systemctl start failed for ci-runner-r1.service');
  await assert.rejects(audited(new AuditLog(failed), context, async () => { await breaks(failed)(); throw failure; }), (err) => err === failure);

  assert.equal(journal.mock.callCount(), 2);
  for (const [call, outcome, error] of [[journal.mock.calls[0], 'success', undefined], [journal.mock.calls[1], 'failure', failure.message]] as const) {
    const [message, entry] = call?.arguments as [string, { outcome: string; error?: string; action: string; target: string; requestId: string; actor: { username: string } }];
    assert.match(message, /could not append operation outcome/);
    assert.deepEqual(
      { outcome: entry.outcome, error: entry.error, action: entry.action, target: entry.target, requestId: entry.requestId, actor: entry.actor.username },
      { outcome, error, action: 'runner.start', target: 'runner', requestId: 'request-1', actor: 'operator' },
    );
  }
});

test('a new audit file is readable and writable by the service alone', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'console-audit-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state', 'audit.jsonl');
  await audited(new AuditLog(path), context, async () => undefined);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});
