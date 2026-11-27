import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { RunnerVmControl } from '../src/vm/ctl.js';
import type { RunnerVm } from '../src/vm/ssh.js';

// vm/ci-runner-ctl-ssh is the forced command for the console's key on the runner VM.
// It runs here as this user, with its hand-off to `sudo` pointed at a stub that only
// reports what it was given, so nothing ever runs with privileges.
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const wrapper = read('vm/ci-runner-ctl-ssh');
const handOff = 'exec sudo -n /usr/local/sbin/ci-runner-ctl "${ARGS[@]}"';

/** What RunnerVm.run puts in SSH_ORIGINAL_COMMAND for `argv`. */
const request = (argv: unknown) => Buffer.from(JSON.stringify(argv), 'utf8').toString('base64');

async function forcedCommand(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ci-runner-ctl-ssh-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tmp = join(root, 'tmp');
  const sudo = join(root, 'sudo');
  await writeFile(sudo, '#!/usr/bin/env python3\nimport json, sys\nprint(json.dumps({"argv": sys.argv[1:], "stdin": sys.stdin.read()}))\n', { mode: 0o755 });
  assert.equal(wrapper.split(handOff).length, 2, 'the wrapper hands off to the helper through sudo -n once');
  await writeFile(join(root, 'ci-runner-ctl-ssh'), wrapper.replace(handOff, handOff.replace('sudo', `'${sudo}'`)));
  await mkdir(tmp);
  return {
    run(command: string | undefined, input = '') {
      const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmp };
      if (command !== undefined) env.SSH_ORIGINAL_COMMAND = command;
      return spawnSync('bash', [join(root, 'ci-runner-ctl-ssh')], { input, encoding: 'utf8', env });
    },
    /** Files the wrapper left in its temporary directory. */
    leftovers: () => readdirSync(tmp),
  };
}

test('the forced command hands a well-formed request to the helper exactly as sent', async (t) => {
  const ssh = await forcedCommand(t);
  for (const argv of [
    ['list'],
    // No extra labels arrives as an empty string and must stay an argument of its own.
    ['create', 'build-1', '', 'https://github.com/o/r'],
    ['create', 'build-1', 'gpu,linux', 'https://github.com/o', 'Default group'],
    ['logs', 'r1', '200'],
    // Nothing is evaluated by a shell on the way.
    ['status', '$(touch pwned); `id` | & > x'],
    ['status', 'é ✓ "quoted" \\ \t'],
    // The bounds themselves: eight arguments of 256 characters each.
    ['list', ...Array.from({ length: 7 }, (_, i) => String(i).repeat(256))],
  ]) {
    const run = ssh.run(request(argv), 'token-from-stdin\n');
    assert.equal(run.status, 0, `${JSON.stringify(argv)}: ${run.stderr}`);
    assert.deepEqual(JSON.parse(run.stdout), {
      argv: ['-n', '/usr/local/sbin/ci-runner-ctl', ...argv],
      stdin: 'token-from-stdin\n',
    }, JSON.stringify(argv));
    assert.deepEqual(ssh.leftovers(), [], 'the decoded request does not stay on disk');
  }
});

test('the forced command refuses anything else with exit 42 and a reason, without running the helper', async (t) => {
  const ssh = await forcedCommand(t);
  for (const [what, command, reason] of [
    ['no command', undefined, 'no command'],
    ['an empty command', '', 'no command'],
    ['an over-long request', 'A'.repeat(4097), 'request too large'],
    ['a shell command line', 'bGlzdA== ; rm -rf /', 'malformed request'],
    ['a bare word', 'list', 'malformed request'],
    ['base64 that is not JSON', Buffer.from('list').toString('base64'), 'malformed request'],
    ['a JSON object', request({ 0: 'list' }), 'malformed request'],
    ['an empty list', request([]), 'malformed request'],
    ['nine arguments', request(['list', ...Array.from({ length: 8 }, () => 'x')]), 'malformed request'],
    ['an argument over 256 characters', request(['status', 'x'.repeat(257)]), 'malformed request'],
    ['an argument with a NUL byte', request(['status', 'a\u0000b']), 'malformed request'],
    ['a number', request(['status', 1]), 'malformed request'],
    ['a nested list', request([['list']]), 'malformed request'],
    ['an empty operation', request(['']), 'malformed request'],
    ['an operation outside the allowlist', request(['shell']), 'operation not permitted'],
    ['an operation in another case', request(['LIST']), 'operation not permitted'],
    ['an operation with a trailing newline', request(['list\n']), 'operation not permitted'],
  ] as const) {
    const run = ssh.run(command);
    assert.equal(run.status, 42, `${what}: ${run.stdout}${run.stderr}`);
    assert.equal(run.stdout, '', `${what}: the helper did not run`);
    assert.deepEqual(JSON.parse(run.stderr), { ok: false, error: reason }, what);
    assert.deepEqual(ssh.leftovers(), [], `${what}: no temporary file is left behind`);
  }
});

test('the forced command, the console and the helper agree on the permitted operations', async () => {
  const permitted = /\ncase \$\{ARGS\[0\]\} in\n\s*([^)]+)\)/.exec(wrapper)?.[1]?.split('|').map((op) => op.trim());
  assert.ok(permitted && permitted.length > 0, 'the wrapper has an allowlist');

  // Settings shows the console's copy as "Permitted operations".
  const shown = /\nconst ALLOWLIST = \[([^\]]*)\]/.exec(read('src/routes/api.ts'))?.[1]?.match(/'([a-z]+)'/g)?.map((op) => op.slice(1, -1));
  assert.deepEqual(shown, permitted, 'the console shows the allowlist the VM enforces');

  // Every operation the console sends must be one the VM lets through.
  const sent = new Set<string>();
  const vm = {
    json: async (argv: string[]) => {
      sent.add(argv[0]!);
      return { instances: [], lines: [] };
    },
  } as unknown as RunnerVm;
  const control = new RunnerVmControl(vm);
  await Promise.all([
    control.list(), control.headroom(), control.logs('r1'), control.start('r1'), control.stop('r1'),
    control.restart('r1'), control.remove('r1'),
    control.create({ name: 'r1', labels: [], url: 'https://github.com/o/r', registrationToken: 'x' }),
  ]);
  for (const operation of sent) assert.ok(permitted.includes(operation), `the console sends ${operation}`);

  // And every operation the VM lets through must be one the helper implements.
  const helper = read('vm/ci-runner-ctl');
  const dispatch = helper.slice(helper.lastIndexOf('\ncase $sub in\n'));
  const implemented = [...dispatch.matchAll(/^ {2}([a-z|]+)\)/gm)].flatMap((match) => match[1]!.split('|'));
  for (const operation of permitted) assert.ok(implemented.includes(operation), `the helper implements ${operation}`);
});
