import { test, expect } from '@playwright/test';
import { executeBatch, planBatch } from '../web/src/batch';
import type { RunnerView } from '../web/src/types';

test('planning respects per-action eligibility and protected runners', () => {
  const runners = [
    { name: 'a', protectedRunner: false, actions: { start: true } },
    { name: 'b', protectedRunner: true, actions: { start: true } },
    { name: 'c', protectedRunner: false, actions: { start: false } },
  ] as RunnerView[];
  const plan = planBatch(runners, new Set(['a', 'b', 'c']), 'start');
  expect(plan.eligible.map(r => r.name)).toEqual(['a']);
  expect(plan.skipped.map(r => r.name)).toEqual(['b', 'c']);
});

test('execution is sequential, deduplicated and continues after a failure', async () => {
  let active = 0;
  const calls: string[] = [];
  const result = await executeBatch(['a', 'b', 'a', 'c'], async name => {
    expect(active++).toBe(0);
    calls.push(name);
    await new Promise(resolve => setTimeout(resolve, 10));
    active--;
    if (name === 'b') throw new Error('VM unreachable');
  }, () => {}, () => false);
  expect(calls).toEqual(['a', 'b', 'c']);
  expect(result.map(r => r.status)).toEqual(['success', 'failure', 'success']);
  expect(result[1].message).toBe('VM unreachable');
});

test('cancellation leaves the current operation alone and skips the queue', async () => {
  let cancelled = false;
  const calls: string[] = [];
  const result = await executeBatch(['a', 'b', 'c'], async name => { calls.push(name); cancelled = true; }, () => {}, () => cancelled);
  expect(calls).toEqual(['a']);
  expect(result.map(r => r.status)).toEqual(['success', 'skipped', 'skipped']);
});

test('expired sessions prevent subsequent requests', async () => {
  const result = await executeBatch(['a', 'b'], async () => { throw Object.assign(new Error('Signed out'), { status: 401 }); }, () => {}, () => false);
  expect(result.map(r => r.status)).toEqual(['failure', 'skipped']);
});
