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
