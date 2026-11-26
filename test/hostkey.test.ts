import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client, type ConnectConfig } from 'ssh2';
import { hostKeyFingerprint } from '../src/health.js';
import { RunnerVm } from '../src/vm/ssh.js';

// A throwaway host key; the fingerprint is what `ssh-keygen -lf` prints for it.
const hostKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDQEqrVSvETxmhUwPEVYi2aCfP/S0kAU2zvksU79sSSK test-vm';
const fingerprint = 'SHA256:GwvPDwPZsGXPy0AO+WQNTeCzMXEaoWIchv8s3PyLO+8';
const [type, base64] = hostKey.split(' ') as [string, string];
const blob = Buffer.from(base64, 'base64');

async function privateKeyFile(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'console-ssh-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'sec1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const path = join(dir, 'key');
  await writeFile(path, privateKey, { mode: 0o600 });
  return path;
}

function vmPinnedTo(value: string, privateKeyPath: string) {
  return new RunnerVm({
    host: 'vm.invalid', port: 22, user: 'crc-control', privateKeyPath,
    hostKey: value, connectTimeoutMs: 1000, commandTimeoutMs: 1000,
  });
}

/** Captures what RunnerVm hands to ssh2 instead of opening a connection. */
function captureConnect(t: TestContext) {
  let last: ConnectConfig | undefined;
  t.mock.method(Client.prototype, 'connect', function (this: Client, config: ConnectConfig) {
    last = config;
    setImmediate(() => this.emit('error', new Error('no network in tests')));
    return this;
  });
  return {
    take() {
      const config = last;
      last = undefined;
      return config;
    },
  };
}

test('every common way of writing the pinned host key pins that key', async (t) => {
  const keyPath = await privateKeyFile(t);
  const connections = captureConnect(t);
  for (const [form, value] of Object.entries({
    'host public key file': hostKey,
    'type and key': `${type} ${base64}`,
    'bare key': base64,
    'ssh-keyscan output': `10.0.0.5 ${type} ${base64}`,
    'ssh-keyscan output for another port': `[10.0.0.5]:2222 ${type} ${base64}`,
    'hashed known_hosts line': `|1|c2FsdHNhbHRzYWx0c2FsdHNhbHQ=|aGFzaGhhc2hoYXNoaGFzaGhhc2g= ${type} ${base64}`,
  })) {
    assert.equal(hostKeyFingerprint(value), fingerprint, form);
    await vmPinnedTo(value, keyPath).run(['list']).catch(() => undefined);
    const verify = connections.take()?.hostVerifier as ((key: Buffer) => boolean) | undefined;
    assert.equal(verify?.(blob), true, `${form}: the real host key is accepted`);
    assert.equal(verify?.(Buffer.from(blob).fill(1, 20)), false, `${form}: another key is refused`);
  }
});

test('a host key value that cannot be pinned is refused at startup', async (t) => {
  const keyPath = await privateKeyFile(t);
  for (const value of [
    `ci-vm ${type}`,
    `ssh-rsa ${base64}`,
    `@cert-authority *.example ${type} ${base64}`,
    'not a key',
  ]) {
    assert.throws(() => vmPinnedTo(value, keyPath), /RUNNER_VM_HOST_KEY/, value);
    assert.doesNotMatch(hostKeyFingerprint(value), /^SHA256:/, value);
  }
});
