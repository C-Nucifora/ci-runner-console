import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

// deploy/deploy.sh changes a real host over SSH, so it is never run here. Only the
// opening of the script it runs on the host is: the checks before the deploy lock,
// with the environment file pointed at a temporary one and every tool a stub.
const deploy = readFileSync(new URL('../deploy/deploy.sh', import.meta.url), 'utf8');
const remote = deploy.slice(deploy.indexOf("<<'REMOTE'\n") + "<<'REMOTE'\n".length, deploy.lastIndexOf('\nREMOTE'));
const lock = 'exec 9>/run/lock/ci-runner-console-deploy\n';
assert.ok(remote.includes(lock) && remote.includes('envfile=/etc/ci-runner-console.env\n'), 'deploy script layout as expected');

const which = (name: string) => execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();

async function host(t: TestContext, tools: { npmBesideNode: boolean; missing?: string }) {
  const root = await mkdtemp(join(tmpdir(), 'deploy-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const nodeBin = join(root, 'node-v22', 'bin');
  await mkdir(bin);
  await mkdir(nodeBin, { recursive: true });
  const stub = (dir: string, name: string, body = 'exit 0') =>
    writeFile(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  for (const name of ['curl', 'python3', 'flock', 'systemd-run']) {
    if (name !== tools.missing) await stub(bin, name);
  }
  // The unit's ExecStart names a Node that is not on the default PATH.
  await stub(bin, 'systemctl', `echo '{ path=${nodeBin}/node ; argv[]=${nodeBin}/node /opt/ci-runner-console/current/dist/index.js ; }'`);
  await stub(nodeBin, 'node');
  if (tools.npmBesideNode) await stub(nodeBin, 'npm');
  for (const name of ['sed', 'dirname']) {
    await symlink(which(name), join(bin, name));
  }
  await writeFile(join(root, 'env'), '');
  const script = `${remote.slice(0, remote.indexOf(lock)).replace('envfile=/etc/ci-runner-console.env', `envfile='${root}/env'`)}echo ready\n`;
  return spawnSync(which('bash'), ['-c', script, 'deploy-remote', '/tmp/crc-release.x', 'build'], {
    encoding: 'utf8',
    env: { PATH: bin },
  });
}

test('the deploy finds npm beside the console\'s own Node', async (t) => {
  const run = await host(t, { npmBesideNode: true });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, 'ready\n');
});

test('the deploy names a tool the host is missing', async (t) => {
  const noNpm = await host(t, { npmBesideNode: false });
  assert.equal(noNpm.status, 1);
  assert.match(noNpm.stderr, /npm/);
  const noFlock = await host(t, { npmBesideNode: true, missing: 'flock' });
  assert.equal(noFlock.status, 1);
  assert.match(noFlock.stderr, /flock/);
});

/**
 * Runs the whole host-side script against a temporary tree: every system path in it
 * is rewritten into `root`, and systemd, ownership changes, npm, curl and sleep are
 * stubs. `releases` are created first, the last of them as the current release.
 */
async function deployOnce(t: TestContext, scenario: { releases: string[]; healthy: boolean; npmFails?: boolean; umask?: string }) {
  const root = await mkdtemp(join(tmpdir(), 'deploy-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [bin, nodeBin, app, stage] = ['bin', 'node-v22/bin', 'app', 'stage'].map((dir) => join(root, dir));
  for (const dir of [bin, nodeBin, join(app!, 'releases'), join(stage!, 'dist'), join(stage!, 'web', 'dist'), join(stage!, 'deploy'), join(root, 'systemd')]) {
    await mkdir(dir!, { recursive: true });
  }
  for (const file of ['package.json', 'package-lock.json', 'deploy/ci-runner-console.service']) {
    await writeFile(join(stage!, file), '');
  }
  for (const release of scenario.releases) await mkdir(join(app!, 'releases', release));
  const current = scenario.releases.at(-1);
  if (current) await symlink(join(app!, 'releases', current), join(app!, 'current'));
  await writeFile(join(root, 'env'), '');

  const build = 'b'.repeat(40);
  const stub = (dir: string, name: string, body: string) => writeFile(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  for (const name of ['flock', 'id', 'chown', 'chgrp', 'sleep']) await stub(bin!, name, 'exit 0');
  await stub(bin!, 'systemd-run', 'echo http://127.0.0.1:8080');
  await stub(bin!, 'systemctl', `[ "$1" = show ] && echo '{ path=${nodeBin}/node ; argv[]=${nodeBin}/node ${app}/current/dist/index.js ; }'; exit 0`);
  await stub(bin!, 'curl', scenario.healthy ? `echo '{"status":"ok","buildId":"${build}"}'` : 'exit 7');
  // install as root would also set owners; here only the files and modes matter.
  await stub(bin!, 'install', `real=${which('install')}\nfor a; do shift; case $skip in 1) skip=; continue;; esac; case $a in -o|-g) skip=1; continue;; esac; set -- "$@" "$a"; done\nexec "$real" "$@"`);
  await stub(nodeBin!, 'node', 'exit 0');
  await stub(nodeBin!, 'npm', scenario.npmFails ? 'exit 1' : 'mkdir node_modules');
  for (const name of ['sed', 'dirname', 'readlink', 'mktemp', 'mkdir', 'cp', 'mv', 'ln', 'rm', 'chmod', 'python3']) {
    await symlink(which(name), join(bin!, name));
  }

  let script = remote;
  for (const [from, to] of [
    ['app=/opt/ci-runner-console\n', `app='${app}'\n`],
    ['envfile=/etc/ci-runner-console.env\n', `envfile='${root}/env'\n`],
    ['unit=/etc/systemd/system/ci-runner-console.service\n', `unit='${root}/systemd/ci-runner-console.service'\n`],
    [lock, `exec 9>'${root}/deploy.lock'\n`],
    [' /etc/ci-runner-console\n', ` '${root}/etc'\n`],
    [' /var/lib/ci-runner-console\n', ` '${root}/state'\n`],
  ] as const) {
    assert.equal(script.split(from).length, 2, `deploy script contains ${JSON.stringify(from)} once`);
    script = script.replace(from, to);
  }
  const code = script.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n');
  assert.doesNotMatch(code, /\/(opt|etc|run|var)\//, 'no system path is left in the script under test');
  const umask = scenario.umask ? `umask ${scenario.umask}\n` : '';
  const run = spawnSync(which('bash'), ['-c', umask + script, 'deploy-remote', stage!, build], { encoding: 'utf8', env: { PATH: bin! } });
  const { readdirSync, readlinkSync, existsSync } = await import('node:fs');
  return {
    run,
    app: app!,
    releases: readdirSync(join(app!, 'releases')).sort(),
    current: existsSync(join(app!, 'current')) ? readlinkSync(join(app!, 'current')).split('/').at(-1) : null,
    build,
  };
}

const release = (c: string) => `${c.repeat(40)}.${c.repeat(8)}`;

test('a release that never became healthy is removed and the previous one stays current', async (t) => {
  for (const scenario of [{ healthy: false }, { healthy: true, npmFails: true }]) {
    const result = await deployOnce(t, { releases: [release('1'), release('2')], ...scenario });
    assert.notEqual(result.run.status, 0, JSON.stringify(scenario));
    assert.deepEqual(result.releases, [release('1'), release('2')], JSON.stringify(scenario));
    assert.equal(result.current, release('2'));
  }
});

test('a successful deploy keeps the new release and the one it replaced', async (t) => {
  const result = await deployOnce(t, { releases: [release('1'), release('a'), 'notes', release('2')], healthy: true });
  assert.equal(result.run.status, 0, result.run.stderr);
  assert.match(result.run.stdout, /Deployed/);
  const [added] = result.releases.filter((name) => name.startsWith(result.build));
  assert.ok(added, 'the new release exists');
  assert.equal(result.current, added);
  assert.deepEqual(result.releases, [release('2'), added, 'notes'].sort());

  const first = await deployOnce(t, { releases: [], healthy: true });
  assert.equal(first.run.status, 0, first.run.stderr);
  assert.equal(first.releases.length, 1);
  assert.equal(first.current, first.releases[0]);
});

test('the service can read every file of a release whatever umask the deploy ran under', async (t) => {
  const result = await deployOnce(t, { releases: [], healthy: true, umask: '077' });
  assert.equal(result.run.status, 0, result.run.stderr);
  const { readdirSync, lstatSync } = await import('node:fs');
  const unreadable: string[] = [];
  const walk = (path: string) => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return;
    const needed = stat.isDirectory() ? 0o050 : 0o040;
    if ((stat.mode & needed) !== needed || (stat.mode & 0o007) !== 0) unreadable.push(`${path} ${(stat.mode & 0o777).toString(8)}`);
    if (stat.isDirectory()) for (const entry of readdirSync(path)) walk(join(path, entry));
  };
  walk(join(result.app, 'releases', result.releases[0]!));
  assert.deepEqual(unreadable, []);
});
