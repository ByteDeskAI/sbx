import type { RunStatus } from './journal.ts';
import { RunError } from './errors.ts';

const live: RunStatus[] = ['ready', 'degraded', 'unknown'];

// Every stored status change. A state may repeat when new evidence confirms it. Cleanup can begin from
// any state except stopped, so no record is ever stranded outside the reach of down or gc.
export const transitions: Readonly<Record<RunStatus, readonly RunStatus[]>> = Object.freeze({
  starting: ['starting', ...live, 'failed', 'stopping'],
  ready: [...live, 'failed', 'stopping'],
  degraded: [...live, 'failed', 'stopping'],
  unknown: [...live, 'failed', 'stopping'],
  failed: ['stopping'],
  stopping: ['stopping', 'stopped', 'failed'],
  stopped: [],
});

export const canTransition = (from: RunStatus, to: RunStatus): boolean => Object.hasOwn(transitions, from) && transitions[from].includes(to);

export function transition(from: RunStatus, to: RunStatus): RunStatus {
  if (!canTransition(from, to)) throw new RunError('RUN_STATE', `A run cannot move from ${from} to ${to}.`, { from, to });
  return to;
}

// The only assignment of a recorded run's status.
export function enter<T extends {status: RunStatus}>(record: T, to: RunStatus): T {
  record.status = transition(record.status, to);
  return record;
}
