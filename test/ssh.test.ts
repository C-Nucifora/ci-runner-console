import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import ssh2, { Client } from 'ssh2';
import { RunnerVm, VmError } from '../src/vm/ssh.js';

const hostKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDQEqrVSvETxmhUwPEVYi2aCfP/S0kAU2zvksU79sSSK test-vm';

async function keyFile(t: TestContext, contents: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'console-ssh-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'key'), contents, { mode: 0o600 });
  return join(dir, 'key');
}

function privateKey(passphrase?: string): string {
  return generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'sec1', format: 'pem', ...(passphrase ? { cipher: 'aes-256-cbc', passphrase } : {}) },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey;
}

// The format ssh-keygen writes by default, which ssh2 parses into a list of keys.
function opensshKey(passphrase?: string): string {
  return ssh2.utils.generateKeyPairSync('ed25519', passphrase ? { passphrase, cipher: 'aes256-ctr', rounds: 4 } : {})
    .private;
}

function vm(privateKeyPath: string) {
  return new RunnerVm({
    host: 'vm.example', port: 22, user: 'crc-control', privateKeyPath, hostKey,
    connectTimeoutMs: 1000, commandTimeoutMs: 1000,
  });
}

function timers() {
  return process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout').length;
}

test('an SSH key that cannot be used is refused at startup', async (t) => {
  for (const [kind, contents] of [
    ['a corrupt file', 'not a key\n'],
    ['a public key', `${hostKey}\n`],
    ['a passphrase-protected key', privateKey('secret')],
    ['a passphrase-protected OpenSSH key', opensshKey('secret')],
  ] as const) {
    const path = await keyFile(t, contents);
    assert.throws(() => vm(path), /RUNNER_VM_KEY_PATH/, kind);
  }
  for (const [kind, contents] of [
    ['a PEM key', privateKey()],
    ['an OpenSSH key', opensshKey()],
  ] as const) {
    const usable = await keyFile(t, contents);
    assert.doesNotThrow(() => vm(usable), kind);
  }
});

test('a connection that cannot even start fails as a VM error and leaves no timer behind', async (t) => {
  const client = vm(await keyFile(t, privateKey()));
  t.mock.method(Client.prototype, 'connect', () => {
    throw new Error('Cannot parse privateKey: Unsupported key format');
  });
  const before = timers();
  await assert.rejects(client.run(['list']), (err) => err instanceof VmError && /Unsupported key format/.test(err.message));
  assert.equal(timers(), before);
});
