import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { test, type TestContext } from 'node:test';
import ssh2, { Client, type ConnectConfig, type ParsedKey } from 'ssh2';
import { RunnerVmControl } from '../src/vm/ctl.js';
import { RunnerVm, VmError } from '../src/vm/ssh.js';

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
    const run = python(snippet('cmd_list'), ['/opt/runners/x', 'x', '', '', '', '', '', state, '/opt/runners', '/opt/actions-runner']);
    assert.equal(run.status, 0, `record ${JSON.stringify(record)}: ${run.stderr}`);
    const instance = JSON.parse(run.stdout) as { managed: boolean; registrationId: number | null };
    assert.equal(instance.managed, true);
    assert.equal(instance.registrationId, expected, `record ${JSON.stringify(record)}`);
  }
});

/**
 * A copy of the helper that runs as this user inside a temporary directory: its
 * fixed paths point there, its root check is dropped, and every command that would
 * change the system is a stub that fails loudly. It can only exercise validation.
 */
async function sandboxedHelper(t: TestContext, options: { accounts?: boolean; systemctl?: boolean; configSh?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ci-runner-ctl-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ['opt/runners', 'opt/runner-dist', 'state', 'bin', 'users', 'systemd']) await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, 'opt/runner-dist/actions-runner-linux-x64-2.336.0.tar.gz'), '');
  await writeFile(join(root, 'ci-runner-ctl.conf'), 'REGISTRATION_URL=https://github.com/o/r\n');
  for (const command of ['useradd', 'userdel', 'runuser', 'systemctl', 'chown', 'getent', 'journalctl', 'tar']) {
    await writeFile(join(root, 'bin', command), `#!/bin/sh\necho "stub ${command} must not run" >&2\nexit 99\n`, { mode: 0o755 });
  }
  if (options.accounts) {
    // Job accounts as files under users/, with every account change logged.
    const users = join(root, 'users');
    const log = join(root, 'accounts.log');
    const stubs = {
      getent: `[ "$1" = passwd ] && [ -e "${users}/$2" ] && { echo "$2:x:999:999::/:/usr/sbin/nologin"; exit 0; }; exit 2`,
      useradd: `for account; do :; done; touch "${users}/$account"; echo "useradd $account" >> "${log}"`,
      userdel: `rm -f "${users}/$1"; echo "userdel $1" >> "${log}"`,
    };
    for (const [command, body] of Object.entries(stubs)) {
      await writeFile(join(root, 'bin', command), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
  }
  if (options.configSh !== undefined) {
    // An unpacked runner whose config.sh does what the test says, run as if by runuser.
    const configSh = join(root, 'config.sh');
    await writeFile(configSh, `#!/bin/sh\n${options.configSh}\n`, { mode: 0o755 });
    const stubs = {
      tar: `while [ "$1" != -C ]; do shift; done; mkdir -p "$2/bin"; echo '#!/bin/sh' > "$2/bin/runsvc.sh"; cp "${configSh}" "$2/config.sh"`,
      chown: 'exit 0',
      runuser: 'shift 2; [ "$1" = -- ] && shift; exec "$@"',
    };
    for (const [command, body] of Object.entries(stubs)) {
      await writeFile(join(root, 'bin', command), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
  }
  if (options.systemctl) {
    await writeFile(join(root, 'bin', 'systemctl'), `#!/bin/sh\necho "systemctl $*" >> "${join(root, 'systemctl.log')}"\n`, { mode: 0o755 });
  }
  let script = helper;
  for (const [from, to] of [
    ['CONF=/etc/ci-runner-ctl.conf', `CONF='${root}/ci-runner-ctl.conf'`],
    ['RUNNERS_DIR=/opt/runners', `RUNNERS_DIR='${root}/opt/runners'`],
    ['LEGACY_DIR=/opt/actions-runner', `LEGACY_DIR='${root}/opt/actions-runner'`],
    ['DIST_DIR=/opt/runner-dist', `DIST_DIR='${root}/opt/runner-dist'`],
    ['STATE_DIR=/var/lib/ci-runner-ctl', `STATE_DIR='${root}/state'`],
    ['[[ $EUID -eq 0 ]] || die "ci-runner-ctl must run as root"', ''],
  ] as const) {
    assert.equal(script.split(from).length, 2, `helper contains ${from} once`);
    script = script.replace(from, to);
  }
  assert.ok(script.includes('/etc/systemd/system/'), 'helper writes units under /etc/systemd/system');
  script = script.replaceAll('/etc/systemd/system/', `${root}/systemd/`);
  await writeFile(join(root, 'ci-runner-ctl'), script);
  return {
    root,
    state: join(root, 'state'),
    accounts: () => (existsSync(join(root, 'accounts.log')) ? readFileSync(join(root, 'accounts.log'), 'utf8').trim().split('\n') : []),
    systemctl: () => (existsSync(join(root, 'systemctl.log')) ? readFileSync(join(root, 'systemctl.log'), 'utf8').trim().split('\n') : []),
    run: (args: string[], input: string) =>
      spawnSync('bash', [join(root, 'ci-runner-ctl'), ...args], {
        input,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}` },
      }),
  };
}

test('create explains a missing or malformed token instead of exiting silently', async (t) => {
  const helperCopy = await sandboxedHelper(t);
  for (const [input, error] of [
    ['', 'expected token on stdin'],
    ['\n', 'expected token on stdin'],
    [`${'A'.repeat(300)}\n`, 'malformed token'],
    ['bad/char-token-xx\n', 'malformed token'],
  ] as const) {
    const run = helperCopy.run(['create', 'newone', '', 'https://github.com/o/r'], input);
    assert.equal(run.stdout.trim(), JSON.stringify({ ok: false, error }), `stdin ${JSON.stringify(input.slice(0, 20))}: ${run.stderr}`);
    assert.equal(run.status, 1);
    assert.equal(existsSync(join(helperCopy.state, 'newone')), false, 'nothing is recorded for the runner');
  }
});

test('only runner directories count as instances, and every directory the helper created stays visible', async (t) => {
  const helperCopy = await sandboxedHelper(t);
  const runners = join(helperCopy.root, 'opt/runners');
  // A create that failed before unpacking leaves a managed directory without config.sh.
  await mkdir(join(runners, 'build-1'));
  await mkdir(join(helperCopy.state, 'build-1'));
  await writeFile(join(helperCopy.state, 'build-1', 'owner'), 'crcjob_0123456789abcdef0123\n');
  // A runner set up by hand, and leftovers that are not runners at all.
  await mkdir(join(runners, 'by-hand'));
  await writeFile(join(runners, 'by-hand', 'config.sh'), '#!/bin/sh\n', { mode: 0o755 });
  await mkdir(join(runners, 'cache'));
  await mkdir(join(helperCopy.root, 'opt/actions-runner'));

  const headroom = helperCopy.run(['headroom'], '');
  assert.equal(headroom.status, 0, headroom.stderr);
  assert.equal(JSON.parse(headroom.stdout).instances, 2);
  const list = helperCopy.run(['list'], '');
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout).instances.map((i: { name: string }) => i.name), ['build-1', 'by-hand']);
});

test('list judges ownership and legacy status by the directories the helper is configured with', async (t) => {
  // The sandbox moves RUNNERS_DIR and LEGACY_DIR, as /etc/ci-runner-ctl.conf may.
  const helperCopy = await sandboxedHelper(t);
  await mkdir(join(helperCopy.root, 'opt/runners/build-1'));
  await mkdir(join(helperCopy.state, 'build-1'));
  await writeFile(join(helperCopy.state, 'build-1', 'owner'), 'crcjob_0123456789abcdef0123\n');
  await writeFile(join(helperCopy.state, 'build-1', 'registration'), '42\n');
  await mkdir(join(helperCopy.root, 'opt/actions-runner'));
  await writeFile(join(helperCopy.root, 'opt/actions-runner/config.sh'), '#!/bin/sh\n', { mode: 0o755 });

  const list = helperCopy.run(['list'], '');
  assert.equal(list.status, 0, list.stderr);
  type Row = { name: string; managed: boolean; legacy: boolean; registrationId: number | null };
  const rows = Object.fromEntries((JSON.parse(list.stdout).instances as Row[]).map((row) => [row.name, row]));
  assert.deepEqual(
    { managed: rows['build-1']?.managed, legacy: rows['build-1']?.legacy, registrationId: rows['build-1']?.registrationId },
    { managed: true, legacy: false, registrationId: 42 },
  );
  assert.deepEqual({ managed: rows['actions-runner']?.managed, legacy: rows['actions-runner']?.legacy }, { managed: false, legacy: true });
});

test('create refuses a label that config.sh would read as an option', async (t) => {
  const helperCopy = await sandboxedHelper(t);
  for (const labels of ['--replace', '--ephemeral', '-x', 'gpu,--replace', '.hidden', '_x']) {
    const run = helperCopy.run(['create', 'newone', labels, 'https://github.com/o/r'], 'AABBCCDDEEFFGGHHIIJJKKLLMMNNO\n');
    assert.equal(run.stdout.trim(), JSON.stringify({ ok: false, error: 'invalid labels' }), `${labels}: ${run.stderr}`);
    assert.equal(existsSync(join(helperCopy.state, 'newone')), false);
  }
});

const token = 'AABBCCDDEEFFGGHHIIJJKKLLMMNNO\n';

test('a create that cannot make the runner directory takes back its record and account', async (t) => {
  const helperCopy = await sandboxedHelper(t, { accounts: true });
  await writeFile(join(helperCopy.root, 'opt/runners/build-4'), 'not a directory');
  const run = helperCopy.run(['create', 'build-4', '', 'https://github.com/o/r'], token);
  assert.equal(run.stdout.trim(), JSON.stringify({ ok: false, error: 'creating the runner directory failed' }), run.stderr);
  assert.equal(existsSync(join(helperCopy.state, 'build-4')), false, 'no record is left to block the name');
  assert.deepEqual(helperCopy.accounts().map((line) => line.split(' ')[0]), ['useradd', 'userdel']);
});

test('a record left without its runner directory no longer blocks the name', async (t) => {
  const account = `crcjob_${createHash('sha256').update('build-5').digest('hex').slice(0, 20)}`;
  for (const accountLeft of [true, false]) {
    // What an interrupted create (account made) or remove (account gone) leaves behind.
    const helperCopy = await sandboxedHelper(t, { accounts: true });
    await mkdir(join(helperCopy.state, 'build-5'));
    await writeFile(join(helperCopy.state, 'build-5', 'owner'), `${account}\n`);
    if (accountLeft) await writeFile(join(helperCopy.root, 'users', account), '');
    const run = helperCopy.run(['create', 'build-5', '', 'https://github.com/o/r'], token);
    assert.doesNotMatch(run.stdout, /incomplete operation/, `account left: ${accountLeft}`);
    // It went on to provision the runner, here stopped by the unpacking stub.
    assert.match(run.stdout, /unpacking failed/, `account left: ${accountLeft}: ${run.stderr}`);
    assert.deepEqual(helperCopy.accounts(), accountLeft ? [`userdel ${account}`, `useradd ${account}`] : [`useradd ${account}`]);
  }
});

test('restarting a stopped runner also brings it back after a reboot', async (t) => {
  const helperCopy = await sandboxedHelper(t, { systemctl: true });
  await mkdir(join(helperCopy.root, 'opt/runners/build-1'));
  await mkdir(join(helperCopy.state, 'build-1'));
  await writeFile(join(helperCopy.state, 'build-1', 'owner'), 'crcjob_0123456789abcdef0123\n');
  await writeFile(join(helperCopy.root, 'systemd', 'ci-runner-build-1.service'), '[Service]\n');
  for (const action of ['stop', 'restart']) {
    const run = helperCopy.run([action, 'build-1'], '');
    assert.equal(run.status, 0, `${action}: ${run.stdout} ${run.stderr}`);
  }
  assert.deepEqual(helperCopy.systemctl().filter((call) => !call.startsWith('systemctl is-active')), [
    'systemctl stop ci-runner-build-1.service',
    'systemctl disable ci-runner-build-1.service',
    'systemctl restart ci-runner-build-1.service',
    'systemctl enable ci-runner-build-1.service',
  ]);
});

test('a create whose config.sh fails before registering says so', async (t) => {
  const helperCopy = await sandboxedHelper(t, {
    accounts: true,
    configSh: 'echo "Libicu\'s dependencies is missing for Dotnet Core 6.0" >&2; exit 1',
  });
  const run = helperCopy.run(['create', 'build-7', '', 'https://github.com/o/r'], token);
  assert.match(run.stdout, /runner configuration failed before registration/, run.stdout);
  // config.sh's own explanation goes to stderr, which the console logs.
  assert.match(run.stderr, /Libicu's dependencies is missing/);
});

/** The helper's one-line JSON refusal for `error`. */
const refusal = (error: string) => JSON.stringify({ ok: false, error });

/** A runner directory the helper created and recorded, optionally with its unit installed. */
async function managedRunner(helperCopy: { root: string; state: string }, name: string, options: { unit?: boolean } = {}) {
  await mkdir(join(helperCopy.root, 'opt/runners', name));
  await mkdir(join(helperCopy.state, name));
  await writeFile(join(helperCopy.state, name, 'owner'), `${jobAccount(name)}\n`);
  if (options.unit) await writeFile(join(helperCopy.root, 'systemd', `ci-runner-${name}.service`), '[Service]\n');
}

const jobAccount = (name: string) => `crcjob_${createHash('sha256').update(name).digest('hex').slice(0, 20)}`;

test('every subcommand refuses the wrong number of arguments and unsafe runner names', async (t) => {
  const helperCopy = await sandboxedHelper(t);
  for (const [args, error] of [
    [[], 'no subcommand'],
    [['frobnicate'], 'unknown subcommand'],
    [['list', 'x'], 'list takes no arguments'],
    [['headroom', 'x'], 'headroom takes no arguments'],
    [['status'], 'status takes 1 argument'],
    [['logs'], 'logs takes 1-2 arguments'],
    [['logs', 'r1', '10', 'x'], 'logs takes 1-2 arguments'],
    [['start'], 'start takes 1 argument'],
    [['stop', 'r1', 'r2'], 'stop takes 1 argument'],
    [['restart'], 'restart takes 1 argument'],
    [['create', 'r1', ''], 'create takes 3-4 arguments'],
    [['create', 'r1', '', 'https://github.com/o/r', '', 'x'], 'create takes 3-4 arguments'],
    [['remove'], 'remove takes 1 argument'],
    // A name is a path under the runners directory, and an argument to config.sh.
    ...['-x', '--help', '..', 'a..b', 'a/b', '../etc', '.hidden', '', 'x'.repeat(64), 'a b', 'a\nb'].map(
      (name) => [['status', name], 'invalid runner name'] as const,
    ),
    ...['logs', 'start', 'stop', 'restart', 'remove'].map((op) => [[op, '../etc'], 'invalid runner name'] as const),
    [['create', '--url', '', 'https://github.com/o/r'], 'invalid runner name'],
    [['logs', 'r1', 'abc'], 'invalid line count'],
    [['logs', 'r1', '12345'], 'invalid line count'],
    [['logs', 'r1', '-1'], 'invalid line count'],
  ] as const) {
    const run = helperCopy.run([...args], '');
    assert.equal(run.stdout.trim(), refusal(error), `${JSON.stringify(args)}: ${run.stderr}`);
    assert.equal(run.status, 1, JSON.stringify(args));
  }
});

test('create refuses a target, group, capacity or name the VM was not set up for, before it changes anything', async (t) => {
  const helperCopy = await sandboxedHelper(t, { accounts: true });
  const runners = join(helperCopy.root, 'opt/runners');
  const attempt = (args: string[]) => helperCopy.run(['create', ...args], token);
  const unchanged = (what: string, name = 'build-1') => {
    assert.deepEqual(helperCopy.accounts(), [], `${what}: no job account was made`);
    assert.equal(existsSync(join(helperCopy.state, name)), false, `${what}: nothing was recorded`);
    assert.equal(existsSync(join(runners, name)), false, `${what}: no runner directory was made`);
  };

  for (const [what, args, error] of [
    ['another repository', ['build-1', '', 'https://github.com/o/other'], 'registration target does not match VM configuration'],
    ['another host', ['build-1', '', 'https://github.example/o/r'], 'registration target does not match VM configuration'],
    ['a runner group the VM does not use', ['build-1', '', 'https://github.com/o/r', 'Default'], 'runner group does not match VM configuration'],
  ] as const) {
    assert.equal(attempt([...args]).stdout.trim(), refusal(error), what);
    unchanged(what);
  }

  // Names are unique whatever their case, including the pre-existing runner's.
  await mkdir(join(helperCopy.root, 'opt/actions-runner'));
  await writeFile(join(helperCopy.root, 'opt/actions-runner/config.sh'), '#!/bin/sh\n', { mode: 0o755 });
  await mkdir(join(runners, 'Build-1'));
  for (const name of ['build-1', 'BUILD-1', 'Actions-Runner']) {
    assert.equal(attempt([name, '', 'https://github.com/o/r']).stdout.trim(), refusal(`a runner instance named ${name} already exists`), name);
    unchanged(name, name === 'build-1' ? name : 'none');
  }

  // MAX_RUNNERS (3 by default) counts every instance on the VM.
  await writeFile(join(runners, 'Build-1', 'config.sh'), '#!/bin/sh\n', { mode: 0o755 });
  await mkdir(join(runners, 'by-hand'));
  await writeFile(join(runners, 'by-hand', 'config.sh'), '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(attempt(['build-2', '', 'https://github.com/o/r']).stdout.trim(), refusal('runner cap reached (3/3)'));
  unchanged('at the cap', 'build-2');

  await rm(join(runners, 'by-hand'), { recursive: true });
  await rm(join(helperCopy.root, 'opt/runner-dist/actions-runner-linux-x64-2.336.0.tar.gz'));
  assert.equal(attempt(['build-2', '', 'https://github.com/o/r']).stdout.trim(), refusal('configured runner distribution is unavailable'));
  unchanged('without the runner distribution', 'build-2');
});

test('create provisions a runner under its own account, with the token only in the environment config.sh reads', async (t) => {
  // config.sh reports how it was called, then registers as GitHub would.
  const helperCopy = await sandboxedHelper(t, {
    accounts: true,
    configSh: [
      'printf "%s\\n" "$@" > args',
      'printf "%s" "$ACTIONS_RUNNER_INPUT_TOKEN" > token-seen',
      'echo \'{"agentId": 4242}\' > .runner',
      'touch .credentials',
    ].join('\n'),
  });
  const calls = join(helperCopy.root, 'systemctl.log');
  await writeFile(join(helperCopy.root, 'bin', 'systemctl'), `#!/bin/sh\necho "$*" >> "${calls}"\n[ "$1" = is-active ] && echo active\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(helperCopy.root, 'ci-runner-ctl.conf'), "REGISTRATION_URL=https://github.com/o/r\nRUNNER_GROUP='Linux builders'\n");

  const run = helperCopy.run(['create', 'build-1', 'gpu,linux', 'https://github.com/o/r', 'Linux builders'], token);
  assert.equal(run.status, 0, `${run.stdout} ${run.stderr}`);
  const dir = join(helperCopy.root, 'opt/runners/build-1');
  // What RunnerVmControl.create reads back.
  assert.deepEqual(JSON.parse(run.stdout), {
    ok: true, name: 'build-1', dir, unit: 'ci-runner-build-1.service', active: 'active', registrationId: 4242,
  });

  const account = jobAccount('build-1');
  assert.deepEqual(helperCopy.accounts(), [`useradd ${account}`]);
  assert.equal(readFileSync(join(dir, 'token-seen'), 'utf8'), token.trim());
  const args = readFileSync(join(dir, 'args'), 'utf8').trim().split('\n');
  assert.deepEqual(args, [
    '--unattended', '--url', 'https://github.com/o/r', '--name', 'build-1', '--work', '_work',
    '--labels', 'gpu,linux', '--runnergroup', 'Linux builders',
  ]);
  assert.ok(!args.some((arg) => arg.includes(token.trim())), 'the token is never an argument');
  assert.equal(readFileSync(join(helperCopy.state, 'build-1', 'owner'), 'utf8'), `${account}\n`);
  assert.equal(readFileSync(join(helperCopy.state, 'build-1', 'registration'), 'utf8'), '4242\n');

  const unit = readFileSync(join(helperCopy.root, 'systemd', 'ci-runner-build-1.service'), 'utf8');
  for (const line of [`User=${account}`, `Group=${account}`, `WorkingDirectory=${dir}`, `ExecStart=${dir}/runsvc.sh`, 'NoNewPrivileges=yes']) {
    assert.ok(unit.split('\n').includes(line), `the unit has ${line}`);
  }
  const systemctl = readFileSync(calls, 'utf8').trim().split('\n');
  assert.deepEqual(systemctl.filter((call) => !call.startsWith('is-active')), ['daemon-reload', 'enable --now ci-runner-build-1.service']);

  // The new runner is listed as the console expects to find it.
  const list = helperCopy.run(['list'], '');
  assert.equal(list.status, 0, list.stderr);
  const [row] = JSON.parse(list.stdout).instances as Record<string, unknown>[];
  assert.deepEqual(
    { name: row?.name, managed: row?.managed, registered: row?.registered, registrationId: row?.registrationId, serviceInstalled: row?.serviceInstalled, legacy: row?.legacy },
    { name: 'build-1', managed: true, registered: true, registrationId: 4242, serviceInstalled: true, legacy: false },
  );
});

test('remove takes away the service, the job account, the runner directory and the record', async (t) => {
  for (const installed of [true, false]) {
    const helperCopy = await sandboxedHelper(t, { accounts: true, systemctl: true });
    await managedRunner(helperCopy, 'build-1', { unit: installed });
    await writeFile(join(helperCopy.root, 'users', jobAccount('build-1')), '');
    const run = helperCopy.run(['remove', 'build-1'], '');
    assert.equal(run.stdout.trim(), JSON.stringify({ ok: true, name: 'build-1' }), `unit installed: ${installed}: ${run.stderr}`);
    assert.deepEqual(
      helperCopy.systemctl(),
      installed
        ? ['systemctl stop ci-runner-build-1.service', 'systemctl disable ci-runner-build-1.service', 'systemctl daemon-reload']
        : ['systemctl daemon-reload'],
    );
    assert.deepEqual(helperCopy.accounts(), [`userdel ${jobAccount('build-1')}`]);
    for (const path of ['systemd/ci-runner-build-1.service', 'opt/runners/build-1', 'state/build-1']) {
      assert.equal(existsSync(join(helperCopy.root, path)), false, `${path} is gone (unit installed: ${installed})`);
    }
  }
});

test('the helper never changes or reads the journal of a runner it does not manage', async (t) => {
  const helperCopy = await sandboxedHelper(t, { systemctl: true });
  // The pre-existing runner and a runner set up by hand: both unmanaged.
  for (const dir of ['opt/actions-runner', 'opt/runners/by-hand']) {
    await mkdir(join(helperCopy.root, dir));
    await writeFile(join(helperCopy.root, dir, 'config.sh'), '#!/bin/sh\n', { mode: 0o755 });
  }
  // A managed runner whose create stopped before its unit was installed.
  await managedRunner(helperCopy, 'build-1');
  for (const [name, error] of [
    ['actions-runner', 'this runner is outside the managed VM inventory'],
    ['by-hand', 'this runner is outside the managed VM inventory'],
    ['build-1', 'runner build-1 has no installed service'],
    ['ghost', 'no such runner instance: ghost'],
  ] as const) {
    for (const op of ['start', 'stop', 'restart', 'logs', ...(name === 'build-1' ? [] : ['remove'])]) {
      const run = helperCopy.run([op, name], '');
      assert.equal(run.stdout.trim(), refusal(error), `${op} ${name}: ${run.stderr}`);
    }
  }
  assert.deepEqual(helperCopy.systemctl().filter((call) => !call.startsWith('systemctl list-unit-files')), [], 'no service was touched');
  assert.ok(existsSync(join(helperCopy.root, 'opt/actions-runner/config.sh')) && existsSync(join(helperCopy.root, 'opt/runners/by-hand/config.sh')));
});

test('logs returns the runner\'s journal lines', async (t) => {
  const helperCopy = await sandboxedHelper(t);
  await managedRunner(helperCopy, 'build-1', { unit: true });
  const calls = join(helperCopy.root, 'journalctl.log');
  await writeFile(
    join(helperCopy.root, 'bin', 'journalctl'),
    `#!/bin/sh\necho "$*" > "${calls}"\nprintf '%s\\n' '2026-11-28T10:00:00+0000 vm runsvc.sh[1]: Listening for Jobs' '2026-11-28T10:00:01+0000 vm runsvc.sh[1]: "quoted" \\ text'\n`,
    { mode: 0o755 },
  );
  const run = helperCopy.run(['logs', 'build-1', '50'], '');
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), {
    ok: true,
    lines: ['2026-11-28T10:00:00+0000 vm runsvc.sh[1]: Listening for Jobs', '2026-11-28T10:00:01+0000 vm runsvc.sh[1]: "quoted" \\ text'],
  });
  assert.equal(readFileSync(calls, 'utf8').trim(), '-u ci-runner-build-1.service -n 50 --no-pager -o short-iso');
});

test('only one change runs on the VM at a time, while reads carry on', async (t) => {
  const helperCopy = await sandboxedHelper(t, { systemctl: true });
  await managedRunner(helperCopy, 'build-1', { unit: true });
  // Another helper process, mid-change, holds the lock.
  const holder = spawn('flock', ['-n', join(helperCopy.state, 'mutation.lock'), 'sh', '-c', 'echo held; cat > /dev/null'], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => holder.kill());
  await new Promise<void>((resolve, reject) => {
    holder.stdout.once('data', () => resolve());
    holder.once('exit', (code) => reject(new Error(`the lock could not be taken (${code})`)));
  });
  for (const args of [['start', 'build-1'], ['stop', 'build-1'], ['restart', 'build-1'], ['remove', 'build-1'], ['create', 'build-2', '', 'https://github.com/o/r']]) {
    const run = helperCopy.run(args, token);
    assert.equal(run.stdout.trim(), refusal('another VM mutation is in progress'), args.join(' '));
  }
  assert.deepEqual(helperCopy.systemctl(), [], 'nothing was changed while the lock was held');
  const list = helperCopy.run(['list'], '');
  assert.equal(list.status, 0, list.stderr);
  assert.equal(JSON.parse(list.stdout).instances.length, 1);

  holder.stdin.end();
  await new Promise((resolve) => holder.once('exit', resolve));
  const stop = helperCopy.run(['stop', 'build-1'], '');
  assert.equal(stop.status, 0, `${stop.stdout} ${stop.stderr}`);
});

/**
 * Two connected in-memory streams. Each chunk arrives on a later turn of the event
 * loop, as from a socket; ssh2's key exchange fails if it arrives within the write.
 */
function streamPair(): [Duplex, Duplex] {
  const sides: Duplex[] = [];
  const side = (other: () => Duplex) => new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      setImmediate(() => {
        other().push(chunk);
        done();
      });
    },
    final(done) {
      setImmediate(() => {
        other().push(null);
        done();
      });
    },
  });
  sides.push(side(() => sides[1]!), side(() => sides[0]!));
  return [sides[0]!, sides[1]!];
}

/**
 * An ed25519 key pair. ssh2's generator drops a leading zero byte from about one key
 * in 150, and neither ssh2 nor ssh-keygen can read such a key, so one is made again.
 */
function ed25519Pair() {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error)) return pair;
  }
}

/**
 * The console's own SSH client against the runner VM's entry point, in memory: an
 * ssh2 server that, like sshd for the console's key, runs the forced command for each
 * exec request, here with its sudo hand-off pointed at the sandboxed helper. The
 * client reaches it over an in-memory stream pair, so no socket is ever opened.
 */
async function vmOverSsh(t: TestContext, helperCopy: Awaited<ReturnType<typeof sandboxedHelper>>) {
  const handOff = 'exec sudo -n /usr/local/sbin/ci-runner-ctl "${ARGS[@]}"';
  const wrapper = readFileSync(new URL('../vm/ci-runner-ctl-ssh', import.meta.url), 'utf8');
  assert.equal(wrapper.split(handOff).length, 2, 'the forced command hands off through sudo once');
  const forcedCommand = join(helperCopy.root, 'ci-runner-ctl-ssh');
  await writeFile(forcedCommand, wrapper.replace(handOff, `exec bash '${join(helperCopy.root, 'ci-runner-ctl')}' "\${ARGS[@]}"`));

  const hostKey = ed25519Pair();
  const consoleKey = ed25519Pair();
  const authorized = (ssh2.utils.parseKey(consoleKey.public) as ParsedKey).getPublicSSH();
  await writeFile(join(helperCopy.root, 'console-key'), consoleKey.private, { mode: 0o600 });
  const commands: string[] = [];

  const sshd = new ssh2.Server({ hostKeys: [hostKey.private] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.method === 'publickey' && ctx.key.data.equals(authorized)) ctx.accept();
      else ctx.reject(['publickey']);
    });
    client.on('session', (acceptSession) => {
      acceptSession().on('exec', (acceptExec, _reject, info) => {
        commands.push(info.command);
        const channel = acceptExec();
        const child = spawn('bash', [forcedCommand], {
          env: { PATH: `${join(helperCopy.root, 'bin')}:${process.env.PATH}`, SSH_ORIGINAL_COMMAND: info.command },
        });
        channel.pipe(child.stdin);
        child.stdout.pipe(channel, { end: false });
        child.stderr.pipe(channel.stderr, { end: false });
        child.on('close', (code) => {
          channel.exit(code ?? 255);
          channel.end();
        });
      });
    });
  });
  const connect = Client.prototype.connect;
  t.mock.method(Client.prototype, 'connect', function (this: Client, config: ConnectConfig) {
    const [consoleSide, vmSide] = streamPair();
    sshd.injectSocket(vmSide as unknown as Socket);
    return connect.call(this, { ...config, sock: consoleSide });
  });
  const vm = new RunnerVm({
    host: 'vm.invalid', port: 22, user: 'crc-control', privateKeyPath: join(helperCopy.root, 'console-key'),
    hostKey: hostKey.public, connectTimeoutMs: 5000, commandTimeoutMs: 20_000,
  });
  return { vm, control: new RunnerVmControl(vm), commands };
}

test('the console\'s requests reach the helper intact over SSH, and its replies come back as the console reads them', async (t) => {
  const helperCopy = await sandboxedHelper(t, {
    accounts: true,
    configSh: [
      'printf "%s\\n" "$@" > args',
      'printf "%s" "$ACTIONS_RUNNER_INPUT_TOKEN" > token-seen',
      'echo \'{"agentId": 77}\' > .runner',
      'touch .credentials',
    ].join('\n'),
  });
  await writeFile(join(helperCopy.root, 'bin', 'systemctl'), '#!/bin/sh\n[ "$1" = is-active ] && echo active\nexit 0\n', { mode: 0o755 });
  const { vm, control, commands } = await vmOverSsh(t, helperCopy);

  const headroom = await control.headroom();
  assert.deepEqual({ managedProtocol: headroom.managedProtocol, cap: headroom.cap, instances: headroom.instances }, { managedProtocol: 1, cap: 3, instances: 0 });

  // No extra labels travels as an empty argument, and the token only on stdin.
  const created = await control.create({ name: 'build-1', labels: [], url: 'https://github.com/o/r', registrationToken: token.trim() });
  const dir = join(helperCopy.root, 'opt/runners/build-1');
  assert.deepEqual(created, { ok: true, name: 'build-1', dir, unit: 'ci-runner-build-1.service', active: 'active', registrationId: 77 });
  assert.equal(readFileSync(join(dir, 'token-seen'), 'utf8'), token.trim());
  assert.ok(!readFileSync(join(dir, 'args'), 'utf8').includes('--labels'), 'no labels were passed to config.sh');
  assert.ok(commands.every((command) => !command.includes(token.trim()) && !Buffer.from(command, 'base64').toString().includes(token.trim())), 'the token never travels in the command');
  await control.create({ name: 'build-2', labels: ['gpu', 'linux.x64'], url: 'https://github.com/o/r', registrationToken: token.trim() });
  assert.match(readFileSync(join(helperCopy.root, 'opt/runners/build-2/args'), 'utf8'), /^--labels\ngpu,linux\.x64$/m);

  const [listed] = await control.list();
  assert.deepEqual(
    { name: listed?.name, managed: listed?.managed, registered: listed?.registered, registrationId: listed?.registrationId, active: listed?.active },
    { name: 'build-1', managed: true, registered: true, registrationId: 77, active: 'active' },
  );

  // The helper's refusals (exit 1, JSON on stdout) and the forced command's (exit 42,
  // JSON on stderr) both reach the caller as the reason given.
  await assert.rejects(control.start('ghost'), (err) => err instanceof VmError && err.message === 'no such runner instance: ghost');
  await assert.rejects(vm.json(['shell']), (err) => err instanceof VmError && err.message === 'operation not permitted');
  await assert.rejects(vm.json(['status', 'x'.repeat(257)]), (err) => err instanceof VmError && err.message === 'malformed request');
});
