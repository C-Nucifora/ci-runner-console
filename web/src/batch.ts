import type { RunnerView } from './types';

export type BatchAction = 'start' | 'stop' | 'restart' | 'delete';
export interface BatchResult { name: string; status: 'success' | 'failure' | 'skipped'; message: string }
export interface BatchProgress {
  action: BatchAction;
  total: number;
  current: string | null;
  results: BatchResult[];
  running: boolean;
}
export const ACTION_LABEL: Record<BatchAction, string> = {
  start: 'Start', stop: 'Stop', restart: 'Restart', delete: 'Delete',
};

export function planBatch(runners: RunnerView[], selected: ReadonlySet<string>, action: BatchAction) {
  const chosen = runners.filter(r => selected.has(r.name));
  return {
    eligible: chosen.filter(r => !r.protectedRunner && r.actions[action]),
    skipped: chosen.filter(r => r.protectedRunner || !r.actions[action]),
  };
}

/** Keep the existing authenticated, state-checked, audited endpoint for each runner. */
export async function executeBatch(
  names: string[],
  perform: (name: string) => Promise<unknown>,
  onProgress: (results: BatchResult[], current: string | null) => void,
  cancelled: () => boolean,
): Promise<BatchResult[]> {
  const results: BatchResult[] = [];
  let sessionExpired = false;
  for (const name of [...new Set(names)]) {
    if (cancelled() || sessionExpired) {
      results.push({ name, status: 'skipped', message: sessionExpired ? 'Sign in again before retrying.' : 'Cancelled before starting.' });
    } else {
      onProgress([...results], name);
      try {
        await perform(name);
        results.push({ name, status: 'success', message: 'Completed' });
      } catch (error) {
        sessionExpired = (error as { status?: number })?.status === 401;
        results.push({ name, status: 'failure', message: error instanceof Error ? error.message : String(error) });
      }
    }
    onProgress([...results], null);
  }
  return results;
}
