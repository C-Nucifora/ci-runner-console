import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
// utils is not a named export Node can see in ssh2's CommonJS build.
import ssh2, { Client, type ParsedKey, type ServerHostKeyAlgorithm } from 'ssh2';
import type { Config } from '../config.js';
import { parseHostKey } from './hostkey.js';

export interface CtlResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * The host key algorithms for each pinnable key type. An OpenSSH server offers all
 * the host keys it has, and ssh2 would pick ed25519 first, so a correct RSA or ECDSA
 * pin would always fail. An RSA key can sign with any of its three algorithms.
 */
const HOST_KEY_ALGORITHMS: Record<string, ServerHostKeyAlgorithm[]> = {
  'ssh-ed25519': ['ssh-ed25519'],
  'ecdsa-sha2-nistp256': ['ecdsa-sha2-nistp256'],
  'ecdsa-sha2-nistp384': ['ecdsa-sha2-nistp384'],
  'ecdsa-sha2-nistp521': ['ecdsa-sha2-nistp521'],
  'ssh-rsa': ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'],
};

export class VmError extends Error {
  constructor(
    message: string,
    readonly stderr?: string,
  ) {
    super(message);
    this.name = 'VmError';
  }
}

/**
 * Speaks the one protocol the runner VM's forced command understands.
 *
 * The key used here is pinned in the VM's authorized_keys to
 * `/usr/local/sbin/ci-runner-ctl-ssh`, so it cannot open a shell or run anything
 * outside the allowlist even if this process is fully compromised. This class is
 * therefore not the security boundary — it is the client of one.
 */
export class RunnerVm {
  readonly #privateKey: Buffer;
  readonly #expectedHostKey: Buffer;
  readonly #hostKeyAlgorithms: ServerHostKeyAlgorithm[];

  constructor(private readonly cfg: Config['vm']) {
    this.#privateKey = readFileSync(cfg.privateKeyPath);
    // ssh2 would only parse the key on the first connection, so a corrupt, public or
    // passphrase-protected key would otherwise pass startup and fail every call.
    const parsed = ssh2.utils.parseKey(this.#privateKey) as ParsedKey | ParsedKey[] | Error;
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!key || key instanceof Error || !key.getPrivatePEM()) {
      throw new Error(
        `RUNNER_VM_KEY_PATH (${cfg.privateKeyPath}) does not hold an unencrypted private key` +
          (key instanceof Error ? `: ${key.message}` : ''),
      );
    }
    const { type, blob } = parseHostKey(cfg.hostKey);
    const algorithms = HOST_KEY_ALGORITHMS[type];
    if (!algorithms) {
      throw new Error(
        `RUNNER_VM_HOST_KEY is a DSA key, which current SSH no longer offers, so it could never be ` +
          `verified. Pin the VM's /etc/ssh/ssh_host_ed25519_key.pub instead.`,
      );
    }
    this.#expectedHostKey = blob;
    this.#hostKeyAlgorithms = algorithms;
  }

  /**
   * Runs one allowlisted operation.
   *
   * `argv` is sent as a base64 JSON array rather than a shell string, so there is
   * no quoting or word-splitting for a caller to abuse. `stdinSecret` (a short-lived
   * GitHub token) is written to the remote stdin so it never appears in the command
   * line, in this host's process table, or in the VM's. `atLeastMs` lengthens the
   * configured command timeout for an operation the VM may legitimately take longer over.
   */
  async run(argv: string[], stdinSecret?: string, atLeastMs = 0): Promise<CtlResult> {
    if (argv.length === 0) throw new VmError('no operation given');
    const payload = Buffer.from(JSON.stringify(argv), 'utf8').toString('base64');

    return new Promise<CtlResult>((resolve, reject) => {
      const conn = new Client();
      let settled = false;
      let ready = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(commandTimer);
        try {
          conn.end();
        } catch {
          /* already closing */
        }
        fn();
      };

      const commandTimer = setTimeout(() => {
        finish(() => reject(new VmError('runner VM operation timed out')));
      }, Math.max(this.cfg.commandTimeoutMs, atLeastMs));

      conn.on('ready', () => {
        ready = true;
        conn.exec(payload, (err, stream) => {
          if (err) return finish(() => reject(new VmError(`exec failed: ${err.message}`)));

          let stdout = '';
          let stderr = '';
          let code = 0;

          stream.on('close', (exitCode: number | null) => {
            code = exitCode ?? 255;
            finish(() => resolve({ code, stdout, stderr }));
          });
          stream.on('data', (d: Buffer) => {
            stdout += d.toString('utf8');
          });
          stream.stderr.on('data', (d: Buffer) => {
            stderr += d.toString('utf8');
          });

          if (stdinSecret !== undefined) {
            stream.write(`${stdinSecret}\n`);
          }
          stream.end();
        });
      });

      conn.on('error', (err) => {
        finish(() => reject(new VmError(`runner VM connection failed: ${err.message}`)));
      });

      // ssh2 reports a hang-up before the VM's banner as an error, but one after the
      // banner and before sign-in completes only as 'close'. Once ready, a dropped
      // connection already settles through the exec callback or stream.
      conn.on('close', () => {
        if (!ready) finish(() => reject(new VmError('runner VM closed the connection before it was ready')));
      });

      try {
        conn.connect({
          host: this.cfg.host,
          port: this.cfg.port,
          username: this.cfg.user,
          privateKey: this.#privateKey,
          readyTimeout: this.cfg.connectTimeoutMs,
          // The runner VM shares a flat LAN with everything else and the control plane
          // does not own that network, so the host key is pinned rather than trusted
          // on first use, and only the pinned key's type is negotiated.
          algorithms: { serverHostKey: this.#hostKeyAlgorithms },
          hostVerifier: (key: Buffer) =>
            key.length === this.#expectedHostKey.length &&
            timingSafeEqual(key, this.#expectedHostKey),
          // Nothing here should ever need an interactive prompt.
          tryKeyboard: false,
        });
      } catch (err) {
        // ssh2 checks its options synchronously, before any socket exists.
        finish(() => reject(new VmError(`runner VM connection failed: ${err instanceof Error ? err.message : String(err)}`)));
      }
    });
  }

  /** Runs an operation and parses its JSON reply, turning `{ok:false}` into an error. */
  async json<T>(argv: string[], stdinSecret?: string, atLeastMs?: number): Promise<T> {
    const reply = await this.run(argv, stdinSecret, atLeastMs);
    // The VM's output is logged on failure, so a token echoed back must not survive.
    const redact = (text: string) => (stdinSecret ? text.split(stdinSecret).join('[redacted]') : text);
    const { code } = reply;
    const stdout = redact(reply.stdout);
    const stderr = redact(reply.stderr);
    const trimmed = stdout.trim();

    let parsed: unknown;
    if (trimmed) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = undefined;
      }
    }

    if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
      const body = parsed as { ok: boolean; error?: string };
      if (body.ok) return parsed as T;
      throw new VmError(body.error ?? 'runner VM rejected the operation', stderr);
    }

    // The forced command exits 42 when it refuses a request outright.
    if (code === 42) {
      throw new VmError(
        firstJsonError(stderr) ?? 'the runner VM refused this operation',
        stderr,
      );
    }
    throw new VmError(
      `unexpected reply from runner VM (exit ${code})`,
      stderr || trimmed,
    );
  }
}

function firstJsonError(stderr: string): string | undefined {
  for (const line of stderr.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(t) as { error?: string };
      if (parsed.error) return parsed.error;
    } catch {
      /* not the line we want */
    }
  }
  return undefined;
}
