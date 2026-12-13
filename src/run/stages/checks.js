import { checkType, runCheck } from '../../checks/index.js';
import { checkRegistry } from '../../plugins/runtime.js';
import { enforceNetworkPolicy } from '../../spi/contracts.js';
import { RunError } from '../errors.js';
import { ownershipCode } from '../ownership.js';
import { startProcess, waitCommand } from './commands.js';
import { configurationStillApproved } from './lifecycle.js';
import { endpointFor } from './listeners.js';
import { nativeOwnershipFailure } from './readiness.js';

const checkTimeout = (value) => Math.min(value ?? 5_000, 30_000);

export async function executeChecks(ctx, batchSignal) {
  const { live, plan, plugins, workloads, values, listeners, run } = ctx;
  try {
    await configurationStillApproved(ctx);
  } catch {
    throw new RunError('CHECK_APPROVAL', 'The run plan or grant changed.');
  }
  // Checks judge the run as it is now, including what they reach through a listener.
  for (const [id, current] of live) {
    if (current.readyAt !== undefined && !current.child?.result) await nativeOwnershipFailure(ctx, id, current);
  }
  const checks = [];
  let runners;
  for (const check of plan.checks) {
    batchSignal.throwIfAborted();
    const timeoutMs = checkTimeout(check.timeoutMs);
    const deadline = AbortSignal.timeout(timeoutMs);
    const attempt = AbortSignal.any([batchSignal, deadline]);
    let result;
    try {
      // A check that names a runner goes to that plug-in. The grant pinned it.
      runners ??= check.runner ? await checkRegistry(plugins) : undefined;
      result = await runCheck(check, {
        values, workloads, run, signal: attempt, timeoutMs,
        target: async ({ phase, target }) => {
          const resolved = phase === 'listener' ? listeners.get(target) : await endpointFor(ctx, target, 0);
          if (resolved?.origin) {
            await enforceNetworkPolicy({
              url: values.value(check.url, check, check.location),
              method: check.method ?? 'GET',
              root: ctx.root,
              machine: ctx.options?.machine,
              step: check.id,
              signal: attempt,
            });
          }
          return resolved;
        },
        endpoint: (id) => endpointFor(ctx, id, 0),
        start: (workload, argv) => startProcess(ctx, workload, 'check', argv, {}, attempt),
        wait: (child) => waitCommand(ctx, child, timeoutMs, attempt),
      }, check.runner ? runners : undefined);
    } catch (error) {
      batchSignal.throwIfAborted();
      result = { code: [ownershipCode, 'CHECK_BODY_LIMIT', 'POLICY_DENIED', 'POLICY_UNAVAILABLE'].includes(error.code) ? error.code :
        deadline.aborted ? 'CHECK_TIMEOUT' : 'CHECK_UNAVAILABLE' };
    }
    const kind = checkType(check) === 'command' ? 'argv' : 'http';
    checks.push({ id: check.id, kind, status: result.code ? 'failed' : 'passed',
      ...result, ...(result.code && { location: check.location }) });
  }
  run.emit('check', { checks: checks.map(({ id, status, code }) => ({ id, status, code })) });
  return checks;
}
