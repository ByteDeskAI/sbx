import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { publishRunNotification, resolveRunSecrets } from '../spi/contracts.js';
import { openRunStore } from '../store/index.js';
import { openControl } from './control.js';
import { RunError } from './errors.js';
import { createEvents } from './events.js';
import { listenerVerifier, ownershipCode } from './ownership.js';
import { prepareRuntime } from './preflight.js';
import { runtimeProviders } from './providers.js';
import { buildBatch, reload, signatures } from './stages/builds.js';
import { executeChecks } from './stages/checks.js';
import { captureContainerLogs, createContext, liveStatus, publish } from './stages/context.js';
import { startControl } from './stages/lifecycle.js';
import { launchListeners } from './stages/listeners.js';
import { awaitReadiness, checkDependencies, health } from './stages/readiness.js';
import { start } from './stages/start.js';
import { runVersion, scopedTree } from './store.js';
import { superviseRun } from './supervisor.js';

export function publicRun(record, now) {
  const { id, generation, revision, status, tree, createdAt, expiresAt, summary } = record;
  const result = { id, generation, revision, tree, createdAt, expiresAt, ...summary, status };
  if (['ready', 'degraded'].includes(status) &&
      (!summary?.evidence || now >= summary.evidence.validUntil || expiresAt !== null && now >= expiresAt)) {
    result.status = 'unknown';
    result.reason = 'EVIDENCE_STALE';
  }
  return result;
}

export async function listRuns({ store: path, tree: input, clock = Date.now, all = false }) {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: all ? [] : [tree] });
  const runs = [];
  for (const id of await store.ids()) {
    const record = await store.read(id);
    if (all || record.tree === tree) runs.push(publicRun(record, clock()));
  }
  runs.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  // A run whose cleanup could not finish stays stopping until down or gc completes it.
  return { version: runVersion, runs, pending: runs.filter(({ status }) => status === 'stopping').map(({ id }) => id) };
}

function collectPlanSecretNames(plan) {
  const names = new Set();
  const scan = (val) => {
    if (!val || typeof val !== 'object') return;
    if (val.kind === 'reference' && val.phase === 'secret') names.add(val.field);
    if (val.kind === 'template') {
      for (const part of val.parts) {
        if (typeof part !== 'string' && part.phase === 'secret') names.add(part.field);
      }
    }
  };
  for (const w of plan.workloads) {
    if (!w.active) continue;
    for (const row of w.environment ?? []) scan(row.value);
    for (const item of w.argvData ?? []) scan(item);
    for (const item of w.probe?.argv ?? []) scan(item);
  }
  for (const check of plan.checks ?? []) {
    for (const item of check.argv ?? []) scan(item);
    for (const val of Object.values(check.environment ?? {})) scan(val);
  }
  return [...names];
}

export function runWorkloads(options, authority, runtime) {
  const processes = runtime.processes ?? runtimeProviders.get('native').open();
  const verifyListener = listenerVerifier(runtime.verifyListener);
  const events = runtime.events ?? createEvents();
  events.subscribe((event) => publishRunNotification({
    event,
    root: options?.tree,
    machine: options?.machine,
  }));
  return superviseRun(options, authority, {
    ...runtime, events, managed: true, processes,
    preflight: (plan, executables, mounts) => prepareRuntime(plan, executables, runtime.engine, mounts),
  }, (checked) => execute(checked, options, authority, runtime, processes, verifyListener));
}

// The steps of one managed run, in order. The stages in ./stages share their state through ctx.
async function execute(checked, options, authority, runtime, processes, verifyListener) {
  const secretNames = collectPlanSecretNames(checked.plan);
  const resolvedSecrets = secretNames.length
    ? await resolveRunSecrets(secretNames, {
      root: checked.plan.inventory.tree.root,
      machine: options?.machine,
      signal: runtime.signal,
    })
    : new Map();
  const ctx = createContext(checked, options, authority, { ...runtime, resolvedSecrets }, processes, verifyListener);
  const { plan, run, order, workloads, builds, live, listeners, seeds, values, containers, cancel, signal, home, tmp } = ctx;
  let stopControl;
  let checkable = false;
  const control = startControl(ctx);

  try {
    stopControl = await openControl(run, signal, {
      check: async (batchSignal) => {
        if (!checkable) throw new RunError('CHECK_UNAVAILABLE', 'The run is not ready for checks.');
        return { checks: await executeChecks(ctx, batchSignal) };
      },
      status: () => ({ status: liveStatus(ctx) }),
      // Stops the run as a stop file does, once the reply that accepts the request has left.
      drain(_signal, replied) {
        replied.then(() => cancel.abort());
        return { accepted: true };
      },
    });
    await Promise.all([mkdir(home, { mode: 0o700 }), mkdir(tmp, { mode: 0o700 })]);
    if (plan.identities?.length) await run.saveIdentities(values.identities);
    await launchListeners(ctx);
    await containers.prepare(order.filter(({ run }) => run === 'container'));
    const first = await signatures(ctx);
    ctx.lastWatch = first.watchesNow;
    await buildBatch(ctx, new Set(builds.map(({ id }) => id)), first.buildsNow, true);
    for (const workload of order) {
      if (workload.stage === 'build' || workload.stage === 'afterReady') continue;
      await checkDependencies(ctx, workload);
      await start(ctx, workload);
    }
    for (const [id, current] of live) await awaitReadiness(ctx, workloads.get(id), current);
    const failure = await health(ctx);
    if (failure) throw failure;
    const afterReady = order.filter(({ stage }) => stage === 'afterReady');
    for (const workload of afterReady) {
      await checkDependencies(ctx, workload);
      await start(ctx, workload);
    }
    if (afterReady.length) {
      const current = await health(ctx);
      if (current) throw current;
    }
    signal.throwIfAborted();
    const status = ctx.buildFailure ? 'degraded' : 'ready';
    checkable = true;
    await publish(ctx, status, ctx.buildFailure ? 'BUILD_FAILED' : null);
    await ctx.onReady?.({
      version: runVersion, id: run.id, generation: run.generation, status,
      revision: plan.inventory.tree.git?.revision ?? null, ...ctx.lastSummary,
    });
    await captureContainerLogs(ctx);
    let probed = '';
    while (!signal.aborted) {
      await delay(ctx.pollMs, undefined, { signal });
      try {
        await reload(ctx);
      } catch (error) {
        if (signal.aborted) break;
        ctx.reloadFailure = error;
      }
      const evidence = await health(ctx);
      const observed = evidence ? evidence.code + ' ' + evidence.step : '';
      if (observed !== probed && !signal.aborted) {
        probed = observed;
        run.emit('probe', { step: evidence?.step, outcome: evidence ? 'failed' : 'ready', code: evidence?.code });
      }
      const buildReason = ctx.buildFailure?.code === 'BUILD_RESTORE_PENDING' ? ctx.buildFailure.code
        : ctx.buildFailure && 'BUILD_FAILED';
      const reason = buildReason ?? ctx.reloadFailure?.code ?? evidence?.code;
      await publish(ctx, reason === 'RESOURCE_UNKNOWN' || reason === ownershipCode && evidence?.unavailable
        ? 'unknown' : reason ? 'degraded' : 'ready', reason, evidence?.step);
      await captureContainerLogs(ctx);
    }
  } catch (error) {
    if (!signal.aborted) {
      await publish(ctx, 'failed', error.code ?? 'RUN_START_FAILED', error.step).catch(() => {});
      throw error;
    }
    if (seeds.size && !ctx.lastSummary) await publish(ctx, 'starting', 'RUN_CANCELLED');
  } finally {
    cancel.abort();
    await Promise.all([stopControl?.(), ...[...listeners.values()].map(({ close }) => close())]);
    await control;
    await captureContainerLogs(ctx, true);
  }
  if (ctx.controlFailure) throw ctx.controlFailure;
}
