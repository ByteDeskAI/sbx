import type { Context } from './contracts.ts';
import { stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { withApprovedPlan } from '../../trust/index.ts';
import { RunError } from '../errors.ts';
import { comparable } from './context.ts';

// Cancels the run on a stop request, at its expiry, or when its tree vanishes. The returned promise
// settles once the run is cancelled; a failure of the loop itself is kept in ctx.controlFailure.
export function startControl(ctx: Context): Promise<void> {
  const { signal, run, clock, cancel, plan, root } = ctx;
  return (async () => {
    while (!signal.aborted) {
      if (await run.stopRequested() || run.expiresAt !== null && clock() >= run.expiresAt) {
        cancel.abort();
        return;
      }
      if (plan.instance.expireWhenTreeVanishes) {
        try {
          await stat(root);
        } catch (error) {
          if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string' || !['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
          cancel.abort();
          return;
        }
      }
      await delay(100, undefined, { signal });
    }
  })().catch((error: unknown) => {
    if (!signal.aborted) {
      ctx.controlFailure = error;
      cancel.abort();
    }
  });
}

export async function configurationStillApproved(ctx: Context): Promise<void> {
  const { options, authority, configuration, pins } = ctx;
  await withApprovedPlan(options, authority, ({ plan: current, executables: currentPins }) => {
    if (comparable(current) !== configuration || JSON.stringify(currentPins) !== pins) {
      throw new RunError('PLAN_CHANGED', 'The checked plan changed. Start a new run to apply it.');
    }
  });
}
