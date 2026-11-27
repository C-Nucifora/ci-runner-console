import { writeFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import type { TestContext } from 'node:test';
import ssh2, { Client, type ConnectConfig, type Connection, type ParsedKey, type ServerChannel } from 'ssh2';
import { RunnerVm } from '../src/vm/ssh.js';

/**
 * An ed25519 key pair. ssh2's generator drops a leading zero byte from about one key
 * in 150, and neither ssh2 nor ssh-keygen can read such a key, so one is made again.
 */
export function ed25519Pair() {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error)) return pair;
  }
}

/**
 * Two connected in-memory streams that behave like the ends of a TCP connection: each
 * chunk arrives on a later turn of the event loop (ssh2's key exchange fails if it
 * arrives within the write), ending one side closes the other, as a FIN does, and
 * destroying one side destroys the other, as a reset does.
 */
export function streamPair(): [Duplex, Duplex] {
  const sides: Duplex[] = [];
  const side = (other: () => Duplex) => new Duplex({
    allowHalfOpen: false,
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
    destroy(err, done) {
      setImmediate(() => other().destroy());
      done(err);
    },
  });
  sides.push(side(() => sides[1]!), side(() => sides[0]!));
  return [sides[0]!, sides[1]!];
}

/** One exec request as the in-memory VM receives it, with both ends of its connection. */
export interface Exec {
  command: string;
  channel: ServerChannel;
  /** The SSH connection, as the VM's sshd holds it. */
  connection: Connection;
  /** The console's end and the VM's end of the transport. */
  consoleSide: Duplex;
  vmSide: Duplex;
}

/**
 * A runner VM's sshd held in memory: an ssh2 server that accepts only the console's key
 * and hands each exec request to `onExec`. The RunnerVm clients `vm()` makes reach it
 * over a stream pair, because Client.prototype.connect is mocked for the test, so no
 * socket is ever opened. Keys are written to `dir`.
 */
export async function inMemorySshd(t: TestContext, dir: string, onExec: (exec: Exec) => void) {
  const hostKey = ed25519Pair();
  const consoleKey = ed25519Pair();
  const authorized = (ssh2.utils.parseKey(consoleKey.public) as ParsedKey).getPublicSSH();
  await writeFile(join(dir, 'console-key'), consoleKey.private, { mode: 0o600 });

  // The server takes up connections in the order the clients connect.
  const transports: { consoleSide: Duplex; vmSide: Duplex }[] = [];
  const opened: Duplex[] = [];
  t.after(() => {
    for (const side of opened) side.destroy();
  });
  const sshd = new ssh2.Server({ hostKeys: [hostKey.private] }, (connection) => {
    const ends = transports.shift()!;
    // A connection a test has cut is expected to fail on the VM's side too.
    connection.on('error', () => undefined);
    connection.on('authentication', (ctx) => {
      if (ctx.method === 'publickey' && ctx.key.data.equals(authorized)) ctx.accept();
      else ctx.reject(['publickey']);
    });
    connection.on('session', (acceptSession) => {
      acceptSession().on('exec', (acceptExec, _reject, info) => {
        onExec({ command: info.command, channel: acceptExec(), connection, ...ends });
      });
    });
  });
  const connect = Client.prototype.connect;
  t.mock.method(Client.prototype, 'connect', function (this: Client, config: ConnectConfig) {
    const [consoleSide, vmSide] = streamPair();
    transports.push({ consoleSide, vmSide });
    opened.push(consoleSide, vmSide);
    sshd.injectSocket(vmSide as unknown as Socket);
    return connect.call(this, { ...config, sock: consoleSide });
  });
  return {
    vm: (timeouts = { connectTimeoutMs: 5000, commandTimeoutMs: 20_000 }) => new RunnerVm({
      host: 'vm.invalid', port: 22, user: 'crc-control', privateKeyPath: join(dir, 'console-key'), hostKey: hostKey.public, ...timeouts,
    }),
  };
}
