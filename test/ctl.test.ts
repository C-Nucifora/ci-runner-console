import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { RunnerVmControl } from '../src/vm/ctl.js';
import type { RunnerVm } from '../src/vm/ssh.js';

const helper = readFileSync(new URL('../vm/ci-runner-ctl', import.meta.url), 'utf8');

test('calls that stop a runner wait longer than the VM gives a runner to stop', async () => {
  const minutes = Number(/\nTimeoutStopSec=(\d+)min\n/.exec(helper)?.[1]);
  assert.ok(minutes > 0, 'the helper sets a stop timeout in the units it writes');
  const asked = new Map<string, number | undefined>();
  const vm = {
    json: async (argv: string[], _secret?: string, atLeastMs?: number) => {
      asked.set(argv[0]!, atLeastMs);
      return { instances: [], lines: [] };
    },
  } as unknown as RunnerVm;
  const control = new RunnerVmControl(vm);
  for (const call of [control.stop('r1'), control.restart('r1'), control.remove('r1'), control.list(), control.headroom(), control.logs('r1')]) {
    await call;
  }
  for (const operation of ['stop', 'restart', 'remove']) {
    assert.ok((asked.get(operation) ?? 0) > minutes * 60_000, `${operation} waits ${asked.get(operation)} ms`);
  }
  // Reads keep the configured budget, so polls still fail fast when the VM hangs.
  for (const operation of ['list', 'headroom', 'logs']) assert.equal(asked.get(operation), undefined, operation);
});
