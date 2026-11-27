import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditKey } from '../web/src/auditKey.js';

test('an intent and its outcome written in the same millisecond get different keys', () => {
  // A mutation writes both under one request id, and nothing keeps their times apart.
  const at = '2026-11-27T10:00:00.000Z';
  const keys = (['pending', 'failure', 'success'] as const).map((outcome) => auditKey({ requestId: 'req-1', at, outcome }));
  assert.equal(new Set(keys).size, keys.length, keys.join(' / '));
});
