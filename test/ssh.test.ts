import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { test, type TestContext } from 'node:test';
import ssh2, { Client, type ConnectConfig } from 'ssh2';
import { RunnerVm, VmError } from '../src/vm/ssh.js';
import { inMemorySshd, type Exec } from './in-memory-sshd.js';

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
// ssh2's generator drops a leading zero byte from about one ed25519 key in 150, and
// neither ssh2 nor ssh-keygen can read such a key, so one is made again.
function opensshKey(passphrase?: string): string {
  for (;;) {
    const key = ssh2.utils.generateKeyPairSync('ed25519', passphrase ? { passphrase, cipher: 'aes256-ctr', rounds: 4 } : {})
      .private;
    if (!(ssh2.utils.parseKey(key, passphrase) instanceof Error)) return key;
  }
}

function vm(privateKeyPath: string, timeouts = { connectTimeoutMs: 1000, commandTimeoutMs: 1000 }) {
  return new RunnerVm({
    host: 'vm.example', port: 22, user: 'crc-control', privateKeyPath, hostKey,
    ...timeouts,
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

test('a VM that hangs up during the handshake fails the call at once, not at the command timeout', async (t) => {
  const client = vm(await keyFile(t, privateKey()), { connectTimeoutMs: 500, commandTimeoutMs: 4000 });
  // ssh2 treats a supplied stream as an open socket, so an in-memory peer stands in
  // for sshd: it sends what it is given, then hangs up as a VM shutting down would.
  let sends = '';
  const connect = Client.prototype.connect;
  t.mock.method(Client.prototype, 'connect', function (this: Client, config: ConnectConfig) {
    const peer = new Duplex({ allowHalfOpen: false, read() {}, write: (_chunk, _encoding, done) => done() });
    if (sends) peer.push(sends);
    peer.push(null);
    return connect.call(this, { ...config, sock: peer });
  });

  for (const [when, banner, reason] of [
    ['after its banner', 'SSH-2.0-OpenSSH_9.9\r\n', /closed the connection before it was ready/],
    ['before its banner', '', /Connection lost before handshake/],
  ] as const) {
    sends = banner;
    const started = Date.now();
    await assert.rejects(client.run(['list']), (err) => err instanceof VmError && reason.test(err.message), when);
    assert.ok(Date.now() - started < 1500, `${when}: settled after ${Date.now() - started} ms`);
  }
});

test('a call given a longer allowance waits that long before timing out', async (t) => {
  const client = vm(await keyFile(t, privateKey()), { connectTimeoutMs: 5000, commandTimeoutMs: 200 });
  // A VM that sends its banner and then nothing more.
  const connect = Client.prototype.connect;
  t.mock.method(Client.prototype, 'connect', function (this: Client, config: ConnectConfig) {
    const peer = new Duplex({ read() {}, write: (_chunk, _encoding, done) => done() });
    peer.push('SSH-2.0-OpenSSH_9.9\r\n');
    t.after(() => peer.destroy());
    return connect.call(this, { ...config, sock: peer });
  });
  const started = Date.now();
  await assert.rejects(client.run(['stop', 'r1'], undefined, 600), /operation timed out/);
  const waited = Date.now() - started;
  assert.ok(waited >= 550 && waited < 2000, `timed out after ${waited} ms`);
});

test('only the pinned host key\'s type is negotiated', async (t) => {
  const usable = await keyFile(t, privateKey());
  let offered: unknown;
  t.mock.method(Client.prototype, 'connect', (config: ConnectConfig) => {
    offered = config.algorithms?.serverHostKey;
    throw new Error('stopped before connecting');
  });
  for (const [pin, expected] of [
    [hostKey, ['ssh-ed25519']],
    [ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 }).public, ['ecdsa-sha2-nistp256']],
    [ssh2.utils.generateKeyPairSync('ecdsa', { bits: 384 }).public, ['ecdsa-sha2-nistp384']],
    [ssh2.utils.generateKeyPairSync('rsa', { bits: 2048 }).public, ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa']],
  ] as const) {
    offered = undefined;
    const client = new RunnerVm({
      host: 'vm.example', port: 22, user: 'crc-control', privateKeyPath: usable, hostKey: pin,
      connectTimeoutMs: 1000, commandTimeoutMs: 1000,
    });
    await assert.rejects(client.run(['list']), VmError);
    assert.deepEqual(offered, expected, pin.split(' ')[0]);
  }
  // ssh2 never offers DSA, so such a pin could never connect.
  const dsa = Buffer.concat([Buffer.from([0, 0, 0, 7]), Buffer.from('ssh-dss'), Buffer.alloc(32, 1)]).toString('base64');
  assert.throws(
    () => new RunnerVm({
      host: 'vm.example', port: 22, user: 'crc-control', privateKeyPath: usable, hostKey: `ssh-dss ${dsa}`,
      connectTimeoutMs: 1000, commandTimeoutMs: 1000,
    }),
    /RUNNER_VM_HOST_KEY.*DSA/,
  );
});

test('a reply the console cannot use is reported with what the VM said, and a token it echoes is hidden', async (t) => {
  const client = vm(await keyFile(t, privateKey()));
  let reply = { code: 0, stdout: '', stderr: '' };
  t.mock.method(client, 'run', async () => reply);
  for (const [given, message, stderr] of [
    [{ code: 0, stdout: '', stderr: '' }, 'unexpected reply from runner VM (exit 0)', ''],
    [{ code: 255, stdout: '', stderr: 'Connection to vm closed.\n' }, 'unexpected reply from runner VM (exit 255)', 'Connection to vm closed.\n'],
    [{ code: 1, stdout: 'Traceback (most recent call last):\n', stderr: '' }, 'unexpected reply from runner VM (exit 1)', 'Traceback (most recent call last):'],
    [{ code: 0, stdout: '{"instances": []}', stderr: '' }, 'unexpected reply from runner VM (exit 0)', '{"instances": []}'],
    [{ code: 0, stdout: '{"ok":true,"instances":[', stderr: 'BrokenPipeError\n' }, 'unexpected reply from runner VM (exit 0)', 'BrokenPipeError\n'],
    [{ code: 1, stdout: '{"ok":false}\n', stderr: '' }, 'runner VM rejected the operation', ''],
    [{ code: 1, stdout: '{"ok":false,"error":"runner cap reached (3/3)"}\n', stderr: 'detail\n' }, 'runner cap reached (3/3)', 'detail\n'],
    // The forced command refuses with exit 42 and its reason as JSON on stderr.
    [{ code: 42, stdout: '', stderr: '{"ok":false,"error":"operation not permitted"}\n' }, 'operation not permitted', '{"ok":false,"error":"operation not permitted"}\n'],
    [{ code: 42, stdout: '', stderr: 'sudo: a password is required\n' }, 'the runner VM refused this operation', 'sudo: a password is required\n'],
  ] as const) {
    reply = { ...given };
    await assert.rejects(client.json(['list']), (err) => {
      assert.ok(err instanceof VmError, JSON.stringify(given));
      assert.deepEqual({ message: err.message, stderr: err.stderr }, { message, stderr }, JSON.stringify(given));
      return true;
    });
  }
  reply = { code: 0, stdout: '\n{"ok":true,"instances":[]}\n', stderr: '' };
  assert.deepEqual(await client.json(['list']), { ok: true, instances: [] });

  const token = 'AABBCCDDEEFFGGHHIIJJKKLLMMNNO';
  reply = { code: 1, stdout: `{"ok":false,"error":"config.sh rejected ${token}"}`, stderr: `Http response code: Unauthorized for ${token}\n` };
  await assert.rejects(client.json(['create', 'r1', '', 'https://github.com/o/r'], token), (err) => {
    assert.ok(err instanceof VmError);
    assert.deepEqual({ message: err.message, stderr: err.stderr }, { message: 'config.sh rejected [redacted]', stderr: 'Http response code: Unauthorized for [redacted]\n' });
    return true;
  });
});

test('a connection that ends mid-operation fails the call at once, not at the command timeout', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'console-ssh-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let drop: (exec: Exec) => void = () => undefined;
  const sshd = await inMemorySshd(t, dir, (exec) => {
    // The helper has begun its answer when the connection goes.
    exec.channel.write('{"ok":true,"instances":[');
    setTimeout(() => drop(exec), 20);
  });
  // Without a prompt settlement, each call would hold the mutation lock until this timeout.
  const client = sshd.vm({ connectTimeoutMs: 2000, commandTimeoutMs: 3000 });
  for (const [how, end, message] of [
    ['the VM closes the connection', ({ vmSide }: Exec) => vmSide.end(), 'unexpected reply from runner VM (exit 255)'],
    ['the VM ends the SSH session', ({ connection }: Exec) => connection.end(), 'unexpected reply from runner VM (exit 255)'],
    ['the helper is killed', ({ channel }: Exec) => { channel.exit('KILL'); channel.end(); }, 'unexpected reply from runner VM (exit 255)'],
    ['the connection is reset', ({ consoleSide }: Exec) => consoleSide.destroy(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })),
      'runner VM connection failed: read ECONNRESET'],
  ] as const) {
    drop = end;
    const started = Date.now();
    await assert.rejects(client.json(['list']), (err) => {
      assert.ok(err instanceof VmError, how);
      assert.equal(err.message, message, how);
      if (message.startsWith('unexpected')) assert.equal(err.stderr, '{"ok":true,"instances":[', `${how}: the partial answer is kept`);
      return true;
    });
    assert.ok(Date.now() - started < 1500, `${how}: settled after ${Date.now() - started} ms`);
  }
});
