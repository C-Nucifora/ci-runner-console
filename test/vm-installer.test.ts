import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// vm/install-vm.sh changes the runner VM as root, so it is never run here. Only its
// opening checks, which change nothing, are run: up to the line that accepts the key,
// with the root check removed.
const installer = readFileSync(new URL('../vm/install-vm.sh', import.meta.url), 'utf8');
const accepted = 'key="$key_type $key_blob"\n';
const rootCheck = /^\[\[ \$EUID == 0 \]\].*\n/m;
assert.ok(installer.includes(accepted) && rootCheck.test(installer), 'installer layout as expected');
const checks = `${installer.slice(0, installer.indexOf(accepted) + accepted.length).replace(rootCheck, '')}echo accepted\n`;

const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDQEqrVSvETxmhUwPEVYi2aCfP/S0kAU2zvksU79sSSK console';

function validate(input: string, env: Record<string, string> = {}) {
  return spawnSync('bash', ['-c', checks, 'install-vm.sh'], {
    input,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', REGISTRATION_URL: 'https://github.com/o/r', MAX_RUNNERS: '3', ...env },
  });
}

test('the VM installer accepts the console key with or without a final newline', () => {
  for (const input of [`${key}\n`, key]) {
    const run = validate(input);
    assert.equal(run.status, 0, `${JSON.stringify(input.slice(-10))}: ${run.stderr}`);
    assert.equal(run.stdout, 'accepted\n');
  }
});

test('the VM installer says which parameter it refused', () => {
  for (const [input, env, named] of [
    [`${key}\n`, { REGISTRATION_URL: 'https://github.com/o/r/' }, /REGISTRATION_URL/],
    [`${key}\n`, { MAX_RUNNERS: 'three' }, /MAX_RUNNERS/],
    [`${key}\n`, { RUNNER_VERSION: 'latest' }, /RUNNER_VERSION/],
    [`${key}\n`, { RUNNER_GROUP: 'ci/runners' }, /RUNNER_GROUP/],
    ['not a key\n', {}, /public key/],
    ['', {}, /public key/],
  ] as const) {
    const run = validate(input, env);
    assert.equal(run.status, 1, JSON.stringify(env));
    assert.equal(run.stdout, '');
    assert.match(run.stderr, named, JSON.stringify(env));
  }
});

test('the VM installer warns when the VM lacks the ICU library the runner needs', () => {
  const probe = /\n(# The runner needs ICU[\s\S]*?\nfi\n)/.exec(installer)?.[1];
  assert.ok(probe, 'installer checks for ICU');
  for (const [libraries, warned] of [['\tlibicuuc.so.74 (libc6,x86-64) => /lib/libicuuc.so.74', false], ['\tlibc.so.6 (libc6,x86-64) => /lib/libc.so.6', true]] as const) {
    const run: SpawnSyncReturns<string> = spawnSync('bash', ['-c', `set -euo pipefail\nldconfig() { printf '%s\\n' ${JSON.stringify(libraries)}; }\ndist=/opt/runner-dist/runner.tar.gz\n${probe}`], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(/ICU/.test(run.stderr), warned, run.stderr);
  }
});
