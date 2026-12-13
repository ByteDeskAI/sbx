import { stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { withApprovedPlan } from '../../trust/index.js';
import { RunError } from '../errors.ts';
import { comparable } from './context.js';

// Cancels the run on a stop request, at its expiry, or when its tree vanishes. The returned promise
// settles once the run is cancelled; a failure of the loop itself is kept in ctx.controlFailure.
export function startControl(ctx) {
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
          if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
          cancel.abort();
          return;
        }
      }
      await delay(100, undefined, { signal });
    }
  })().catch((error) => {
    if (!signal.aborted) {
      ctx.controlFailure = error;
      cancel.abort();
    }
  });
}

export async function configurationStillApproved(ctx) {
  const { options, authority, configuration, pins } = ctx;
  await withApprovedPlan(options, authority, ({ plan: current, executables: currentPins }) => {
    if (comparable(current) !== configuration || JSON.stringify(currentPins) !== pins) {
      throw new RunError('PLAN_CHANGED', 'The checked plan changed. Start a new run to apply it.');
    }
  });
}
