const KEY_TYPE = /^(ssh-ed25519|ssh-rsa|ssh-dss|ecdsa-sha2-nistp(256|384|521))$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Reads the pinned host key (RUNNER_VM_HOST_KEY) in any form an operator is likely
 * to paste: the VM's `/etc/ssh/ssh_host_*_key.pub` line, `type base64`, the bare
 * base64 key, or an `ssh-keyscan` / known_hosts line (`host type base64`). Throws
 * on anything else rather than pinning bytes that can never match.
 */
export function parseHostKey(value: string): { type: string; blob: Buffer } {
  const tokens = value.trim().split(/\s+/);
  if (tokens[0]?.startsWith('@')) {
    throw new Error('RUNNER_VM_HOST_KEY must be a plain host key; @cert-authority and @revoked lines cannot be pinned');
  }
  let stated: string | undefined;
  let base64: string | undefined;
  if (tokens.length === 1) {
    base64 = tokens[0];
  } else {
    const at = tokens.findIndex((token, i) => KEY_TYPE.test(token) && i + 1 < tokens.length);
    if (at >= 0) [stated, base64] = [tokens[at], tokens[at + 1]];
  }
  const blob = base64 && BASE64.test(base64) ? Buffer.from(base64, 'base64') : Buffer.alloc(0);
  // The key blob starts with its own type name, which must agree with the label.
  const length = blob.length >= 4 ? blob.readUInt32BE(0) : 0;
  const type = blob.subarray(4, 4 + length).toString('latin1');
  if (length === 0 || blob.length < 4 + length || !KEY_TYPE.test(type) || (stated && stated !== type)) {
    throw new Error(
      'RUNNER_VM_HOST_KEY did not parse as an SSH host key. Use the VM\'s ' +
        '/etc/ssh/ssh_host_ed25519_key.pub line or the output of ssh-keyscan -t ed25519 <host>.',
    );
  }
  return { type, blob };
}
