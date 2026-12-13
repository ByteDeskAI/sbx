import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fingerprint, outputTransaction, withBuildLock } from '../builds.js';
import { RunError } from '../errors.ts';
import { edgesOf, targetOf } from '../preflight.js';
import { problem } from '../probes.js';
import { retire } from './commands.js';
import { publish, toObject } from './context.js';
import { runJob } from './jobs.js';
import { configurationStillApproved } from './lifecycle.js';
import { awaitReadiness, checkDependencies } from './readiness.js';
import { start } from './start.js';

export async function signatures(ctx) {
  const { builds, root, outputs, watched, workloads } = ctx;
  const buildsNow = new Map();
  const watchesNow = new Map();
  for (const build of builds) {
    buildsNow.set(build.id, await fingerprint(root, build.inputs, [...outputs, ...build.exclude]));
  }
  for (const id of watched) {
    watchesNow.set(id, await fingerprint(root, workloads.get(id).watch.map((path) => join(root, path)), outputs));
  }
  return { buildsNow, watchesNow };
}

function buildSelection(ctx, ids) {
  const { builds, workloads } = ctx;
  return builds.filter((build) => {
    if (edgesOf(workloads.get(build.id)).some((edge) => ids.has(targetOf(edge)))) ids.add(build.id);
    return ids.has(build.id);
  });
}

export async function buildBatch(ctx, ids, known, initial) {
  const { run, root, signal, tmp, workloads, outputs, failedBuilds, pendingRestarts, jobStates } = ctx;
  if (!ids.size) return;
  const selected = buildSelection(ctx, ids);
  const built = selected.map(({ id }) => id);
  run.emit('build', { phase: 'start', builds: built, initial });
  if (!initial) await publish(ctx, 'degraded', 'BUILD_PENDING');
  try {
    await withBuildLock(root, async () => {
      let before = known;
      while (true) {
        signal.throwIfAborted();
        const after = new Map();
        let success = true;
        const release = await outputTransaction(root, selected.flatMap((build) => build.outputs), join(tmp, 'build-backup'),
          async (stage) => {
            for (const { id } of selected) {
              const workload = workloads.get(id);
              await checkDependencies(ctx, workload);
              if (!await runJob(ctx, workload, undefined, { SBX_BUILD_STAGE: stage })) { success = false; break; }
            }
            for (const build of selected) {
              after.set(build.id, await fingerprint(root, build.inputs, [...outputs, ...build.exclude]));
            }
            return success && selected.every(({ id }) => before.get(id) === after.get(id));
          });
        if (release) {
          ctx.buildGeneration++;
          for (const build of selected) {
            failedBuilds.delete(build.id);
            ctx.lastBuild.set(build.id, after.get(build.id));
            if (!initial) for (const id of build.consumers) pendingRestarts.add(id);
          }
          ctx.buildFailure = undefined;
          run.emit('build', { phase: 'finish', builds: built, outcome: 'succeeded', buildGeneration: ctx.buildGeneration });
          return;
        }
        if (!success) throw new RunError('BUILD_FAILED', 'A build completed unsuccessfully.');
        before = after;
        await delay(120, undefined, { signal });
      }
    });
  } catch (error) {
    ctx.buildFailure = error;
    run.emit('build', { phase: 'finish', builds: built, outcome: signal.aborted ? 'cancelled' : 'failed', code: error.code });
    if (initial && error.code !== 'BUILD_FAILED') throw error;
    for (const { id } of selected) {
      failedBuilds.add(id);
      if (error.code !== 'BUILD_BUSY') ctx.lastBuild.set(id, known.get(id));
    }
    if (initial && selected.some(({ id, consumers }) => jobStates.get(id).status !== 'succeeded' && consumers.length)) {
      throw problem('DEPENDENCY_FAILED', selected.find(({ id }) => jobStates.get(id).status !== 'succeeded').consumers[0]);
    }
  }
}

async function restartPending(ctx) {
  const { reloadClosure, pendingRestarts, live, endpoints, fixtures } = ctx;
  const restarting = reloadClosure(pendingRestarts);
  const previousPorts = new Map();
  for (const { id } of restarting.toReversed()) {
    const current = live.get(id);
    if (current) {
      previousPorts.set(id, current.endpoint?.port);
      live.delete(id);
      endpoints.delete(id);
      fixtures.delete(id);
      await retire(ctx, current.child);
      if (current.exports) await rm(current.exports.directory, { recursive: true, force: true });
    }
  }
  for (const workload of restarting) {
    await checkDependencies(ctx, workload);
    await start(ctx, workload, previousPorts.get(workload.id));
  }
  for (const workload of restarting) await awaitReadiness(ctx, workload, live.get(workload.id));
  pendingRestarts.clear();
}

export async function reload(ctx) {
  const { clock, failedBuilds, pendingRestarts } = ctx;
  const { buildsNow, watchesNow } = await signatures(ctx);
  const changed = [...buildsNow].filter(([id, value]) => ctx.lastBuild.get(id) !== value).map(([id]) => id);
  const changedWatches = [...watchesNow].filter(([id, value]) => ctx.lastWatch.get(id) !== value).map(([id]) => id);
  if (!changed.length && !changedWatches.length) {
    ctx.pendingBuild = undefined;
    return;
  }
  const key = JSON.stringify([toObject(buildsNow), toObject(watchesNow)]);
  if (ctx.pendingBuild?.key !== key) {
    ctx.pendingBuild = { key, at: clock() };
    return;
  }
  if (clock() - ctx.pendingBuild.at < 120) return;
  await configurationStillApproved(ctx);
  ctx.lastWatch = watchesNow;
  for (const id of changedWatches) pendingRestarts.add(id);
  if (changed.length) await buildBatch(ctx, new Set([...changed, ...failedBuilds]), buildsNow, false);
  if (!ctx.buildFailure && pendingRestarts.size) await restartPending(ctx);
  ctx.reloadFailure = undefined;
}
