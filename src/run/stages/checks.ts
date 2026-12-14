import type { Summary, CheckResult } from '../../checks/contracts.ts';
import type { Context } from './contracts.ts';
import { checkType, runCheck } from '../../checks/index.ts';
import { checkRegistry } from '../../plugins/runtime.ts';
import { enforceNetworkPolicy } from '../../spi/contracts.ts';
import { RunError } from '../errors.ts';
import { ownershipCode } from '../ownership.ts';
import { startProcess, waitCommand } from './commands.ts';
import { configurationStillApproved } from './lifecycle.ts';
import { endpointFor } from './listeners.ts';
import { nativeOwnershipFailure } from './readiness.ts';

const checkTimeout = (value: number | undefined) => Math.min(value ?? 5_000, 30_000);

export async function executeChecks(ctx: Context, batchSignal: AbortSignal): Promise<Summary['checks']> {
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
  const checks: Summary['checks'] = [];
  let runners;
  for (const check of plan.checks) {
    batchSignal.throwIfAborted();
    const timeoutMs = checkTimeout(check.timeoutMs);
    const deadline = AbortSignal.timeout(timeoutMs);
    const attempt = AbortSignal.any([batchSignal, deadline]);
    let result: CheckResult;
    try {
      // A check that names a runner goes to that plug-in. The grant pinned it.
      runners ??= check.runner ? await checkRegistry(plugins) : undefined;
      result = await runCheck(check, {
        values: {
          argv: (args, caller) => values.argv(args, caller) ?? [],
          value: (data, _check, location) => String(values.value(data, undefined, location)),
        }, workloads, run, signal: attempt, timeoutMs,
        target: async ({ phase, target }) => {
          if (!target) return undefined;
          const resolved = phase === 'listener' ? listeners.get(target) : await endpointFor(ctx, target, 0);
          if (resolved?.origin) {
            await enforceNetworkPolicy({
              url: String(values.value(check.url, undefined, check.location)),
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
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
      result = { code: [ownershipCode, 'CHECK_BODY_LIMIT', 'POLICY_DENIED', 'POLICY_UNAVAILABLE'].includes(code) ? code :
        deadline.aborted ? 'CHECK_TIMEOUT' : 'CHECK_UNAVAILABLE' };
    }
    const kind = checkType(check) === 'command' ? 'argv' : 'http';
    checks.push({ id: check.id, kind, status: result.code ? 'failed' : 'passed',
      ...result, ...(result.code && { location: check.location }) });
  }
  run.emit('check', { checks: checks.map(({ id, status, code }) => ({ id, status, code })) });
  return checks;
}
