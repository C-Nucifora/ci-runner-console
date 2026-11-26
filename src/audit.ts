import { mkdir, open } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { dirname } from 'node:path';
import type { Identity } from './auth/session.js';

export interface AuditEntry {
  at: string;
  actor: { sub: string; username: string; email: string | null };
  action: string;
  target: string | null;
  params: Record<string, unknown>;
  outcome: 'pending' | 'success' | 'failure';
  error?: string;
  durationMs: number;
  requestId: string;
}

/**
 * Append-only JSONL. Append-only is a feature here rather than a limitation: an
 * audit trail the application can rewrite is not much of an audit trail. Rotation
 * is left to logrotate.
 *
 * Nothing that reaches this file may contain a registration or removal token. The
 * call sites pass tokens separately from `params` for exactly that reason, and a
 * failure records its error message, so error text must never include one either.
 */
export class AuditLog {
  constructor(private readonly path: string) {}

  async record(entry: AuditEntry): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const file = await open(this.path, 'a+', 0o600);
    try {
      const { size } = await file.stat();
      const last = Buffer.alloc(1);
      if (size) await file.read(last, 0, 1, size - 1);
      const separator = size && last[0] !== 10 ? '\n' : '';
      await file.appendFile(`${separator}${JSON.stringify(entry)}\n`);
      await file.sync();
      if (size === 0) {
        const directory = await open(dirname(this.path), 'r');
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
    } finally {
      await file.close();
    }
  }

  /** Most recent entries first, with bounded memory use. */
  async tail(limit = 200): Promise<AuditEntry[]> {
    let handle;
    try {
      handle = await open(this.path, 'r');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new AuditUnavailableError('read', err);
    }
    const stream = handle.createReadStream({ autoClose: false });
    try {
      const entries: AuditEntry[] = [];
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        if (!line.trim()) continue;
        try {
          entries.push(JSON.parse(line) as AuditEntry);
          if (entries.length > limit) entries.shift();
        } catch {
          /* A partial final line can follow an interrupted write. */
        }
      }
      return entries.reverse();
    } catch (err) {
      throw new AuditUnavailableError('read', err);
    } finally {
      stream.destroy();
      await handle.close();
    }
  }
}

/** The audit file could not be used. Without a durable intent nothing privileged runs. */
export class AuditUnavailableError extends Error {
  constructor(operation: 'read' | 'written', cause: unknown) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    super(
      `The audit log cannot be ${operation} (${code ?? 'unknown error'}).` +
        (operation === 'written' ? ' Runner changes are blocked until it is fixed.' : ''),
      { cause },
    );
    this.name = 'AuditUnavailableError';
  }
}

export interface AuditContext {
  identity: Identity;
  action: string;
  target?: string | null;
  params?: Record<string, unknown>;
  requestId: string;
}

/**
 * Records a privileged operation that was refused before it started, such as a
 * change to a protected runner or a create beyond the cap, so the attempt is tied
 * to the person who made it. Nothing was changed, so an unwritable audit file
 * sends the entry to the system journal rather than masking the refusal.
 */
export async function recordRefusal(log: AuditLog, ctx: AuditContext, err: Error): Promise<void> {
  const entry: AuditEntry = {
    actor: { sub: ctx.identity.sub, username: ctx.identity.username, email: ctx.identity.email },
    action: ctx.action,
    target: ctx.target ?? null,
    params: ctx.params ?? {},
    requestId: ctx.requestId,
    outcome: 'failure',
    error: err.message,
    at: new Date().toISOString(),
    durationMs: 0,
  };
  try {
    await log.record(entry);
  } catch (writeErr) {
    console.error('[audit] could not append refused operation', entry, writeErr instanceof Error ? writeErr.message : writeErr);
  }
}

/**
 * Wraps a mutating operation so that it is recorded whether it succeeds or fails.
 * A failed privileged action is at least as interesting as a successful one.
 */
export async function audited<T>(
  log: AuditLog,
  ctx: AuditContext,
  fn: () => Promise<T>,
): Promise<T> {
  const started = Date.now();
  const event = {
    actor: { sub: ctx.identity.sub, username: ctx.identity.username, email: ctx.identity.email },
    action: ctx.action,
    target: ctx.target ?? null,
    params: ctx.params ?? {},
    requestId: ctx.requestId,
  };
  try {
    await log.record({ ...event, at: new Date().toISOString(), outcome: 'pending', durationMs: 0 });
  } catch (err) {
    throw new AuditUnavailableError('written', err);
  }

  async function outcome(status: 'success' | 'failure', err?: unknown) {
    const entry = {
      ...event,
      outcome: status,
      ...(err === undefined ? {} : { error: err instanceof Error ? err.message : String(err) }),
      at: new Date().toISOString(),
      durationMs: Date.now() - started,
    };
    try {
      await log.record(entry);
    } catch (writeErr) {
      // Keep the original operation result. The durable intent can be matched
      // to the system journal if the audit file became unwritable mid-operation.
      console.error('[audit] could not append operation outcome', entry, writeErr instanceof Error ? writeErr.message : writeErr);
    }
  }
  let result: T;
  try {
    result = await fn();
  } catch (err) {
    await outcome('failure', err);
    throw err;
  }
  await outcome('success');
  return result;
}
