import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// vm/ci-runner-ctl runs as root on the runner VM, so it is never executed here.
// Its embedded Python snippets are pure functions of their arguments and the state
// directory, so they are exercised directly against temporary directories.
const helper = readFileSync(new URL('../vm/ci-runner-ctl', import.meta.url), 'utf8');

/** The Python program a helper function feeds to `python3 -` through a heredoc. */
function snippet(fn: string): string {
  const start = helper.indexOf(`\n${fn}() {`);
  assert.ok(start >= 0, `helper defines ${fn}`);
  const match = /<<'PY'\n([\s\S]*?)\nPY\n/.exec(helper.slice(start));
  assert.ok(match, `${fn} has a Python snippet`);
  return match[1]!;
}

function python(program: string, args: string[]) {
  return spawnSync('python3', ['-', ...args], { input: program, encoding: 'utf8' });
}

test('list reports an unreadable registration record as unknown instead of failing', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'ci-runner-ctl-test-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  await mkdir(join(state, 'x'));
  await writeFile(join(state, 'x', 'owner'), 'crcjob_0123456789abcdef0123\n');

  for (const [record, expected] of [['42\n', 42], ['', null], ['garbage', null]] as const) {
    await writeFile(join(state, 'x', 'registration'), record);
    const run = python(snippet('cmd_list'), ['/opt/runners/x', 'x', '', '', '', '', '', state]);
    assert.equal(run.status, 0, `record ${JSON.stringify(record)}: ${run.stderr}`);
    const instance = JSON.parse(run.stdout) as { managed: boolean; registrationId: number | null };
    assert.equal(instance.managed, true);
    assert.equal(instance.registrationId, expected, `record ${JSON.stringify(record)}`);
  }
});
