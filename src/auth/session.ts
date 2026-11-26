import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

export interface Identity {
  sub: string;
  username: string;
  email: string | null;
  name: string | null;
  groups: string[];
}

interface SessionRecord {
  identity: Identity;
  expiresAt: number;
}

/**
 * Sessions are held in memory only.
 *
 * That means a restart signs everyone out, which for an internal console with a
 * handful of operators is a fair trade for never persisting a credential-equivalent
 * to disk. The cookie carries an opaque id plus an HMAC, so a forged or tampered
 * cookie is rejected before any lookup happens.
 */
export class SessionStore {
  readonly #sessions = new Map<string, SessionRecord>();
  readonly #secret: Buffer;

  constructor(
    secret: string,
    private readonly ttlSeconds: number,
  ) {
    this.#secret = Buffer.from(secret, 'utf8');
  }

  create(identity: Identity): string {
    this.#sweep();
    const id = randomBytes(32).toString('base64url');
    this.#sessions.set(id, {
      identity,
      expiresAt: Date.now() + this.ttlSeconds * 1000,
    });
    return `${id}.${this.#sign(id)}`;
  }

  get(cookie: string | undefined): Identity | null {
    if (!cookie) return null;
    const sep = cookie.lastIndexOf('.');
    if (sep <= 0) return null;

    const id = cookie.slice(0, sep);
    const mac = cookie.slice(sep + 1);
    if (!this.#verify(id, mac)) return null;

    const record = this.#sessions.get(id);
    if (!record) return null;
    if (record.expiresAt <= Date.now()) {
      this.#sessions.delete(id);
      return null;
    }
    return record.identity;
  }

  destroy(cookie: string | undefined): void {
    if (!cookie) return;
    const sep = cookie.lastIndexOf('.');
    if (sep <= 0) return;
    this.#sessions.delete(cookie.slice(0, sep));
  }

  #sign(id: string): string {
    return createHmac('sha256', this.#secret).update(id).digest('base64url');
  }

  #verify(id: string, mac: string): boolean {
    const expected = Buffer.from(this.#sign(id), 'utf8');
    const given = Buffer.from(mac, 'utf8');
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  #sweep(): void {
    const now = Date.now();
    for (const [id, record] of this.#sessions) {
      if (record.expiresAt <= now) this.#sessions.delete(id);
    }
  }
}

/**
 * Short-lived state for an in-flight OIDC login: the PKCE verifier, the CSRF state
 * value, the nonce, and where to send the user afterwards.
 *
 * None of it is held here. It is sealed with AES-256-GCM into the login cookie, so
 * the unauthenticated /auth/login costs the server no memory however often it is
 * called, the PKCE verifier stays confidential, and any tampering fails to open.
 * The browser drops the cookie once the callback consumes it, and the identity
 * provider accepts each authorization code only once.
 */
export class LoginStateStore {
  readonly #key: Buffer;

  constructor(secret: string) {
    this.#key = Buffer.from(hkdfSync('sha256', secret, '', 'ci-runner-console login state', 32));
  }

  /** Returns a fresh CSRF state value and the sealed cookie value bound to it. */
  create(data: { verifier: string; nonce: string; returnTo: string }): { state: string; sealed: string } {
    const state = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + 10 * 60 * 1000;
    // The return path goes after the header verbatim, so its size is predictable.
    const plain = `${JSON.stringify({ state, verifier: data.verifier, nonce: data.nonce, expiresAt })}\n${data.returnTo}`;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return { state, sealed: Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url') };
  }

  /** Opens a sealed login cookie, provided it is intact, unexpired and was issued for `state`. */
  consume(state: string | undefined, sealed: string | undefined) {
    if (!state || !sealed) return null;
    const raw = Buffer.from(sealed, 'base64url');
    if (raw.length <= 28) return null;
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#key, raw.subarray(0, 12), { authTagLength: 16 });
      decipher.setAuthTag(raw.subarray(12, 28));
      const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
      const split = plain.indexOf('\n');
      const entry = JSON.parse(plain.slice(0, split)) as { state: string; verifier: string; nonce: string; expiresAt: number };
      if (entry.state !== state || !(entry.expiresAt > Date.now())) return null;
      return { verifier: entry.verifier, nonce: entry.nonce, returnTo: plain.slice(split + 1) };
    } catch {
      return null;
    }
  }
}
