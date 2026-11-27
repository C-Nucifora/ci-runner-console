/**
 * The React key for an entry in the Settings audit list. A mutation writes its intent
 * and its outcome under one request id, and both can carry the same millisecond, so
 * the outcome is part of the key.
 */
export function auditKey(entry: { requestId: string; at: string; outcome: string }): string {
  return `${entry.requestId}-${entry.at}-${entry.outcome}`;
}
