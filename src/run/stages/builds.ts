import type { Build } from '../preflight.ts';
type Fingerprints = Map<string, string>;
interface Signatures { buildsNow: Fingerprints; watchesNow: Fingerprints }
import type { Context } from './contracts.ts';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fingerprint, outputTransaction, withBuildLock } from '../builds.ts';
import { failureCode } from '../recovery.ts';
import { RunError } from '../errors.ts';
import { edgesOf, targetOf } from '../preflight.ts';
import { problem } from '../probes.ts';
import { retire } from './commands.ts';
import { publish, required, toObject } from './context.ts';
import { runJob } from './jobs.ts';
import { configurationStillApproved } from './lifecycle.ts';
import { awaitReadiness, checkDependencies } from './readiness.ts';
import { start } from './start.ts';

export async function signatures(ctx: Context): Promise<Signatures> {
  const { builds, root, outputs, watched, workloads } = ctx;
  const buildsNow = new Map<string, string>();
  const watchesNow = new Map<string, string>();
  for (const build of builds) {
    buildsNow.set(build.id, await fingerprint(root, build.inputs, [...outputs, ...build.exclude]));
  }
  for (const id of watched) {
    watchesNow.set(id, await fingerprint(root, (required(workloads, id).watch ?? []).map((path) => join(root, path)), outputs));
  }
  return { buildsNow, watchesNow };
}

function buildSelection(ctx: Context, ids: Set<string>): Build[] {
  const { builds, workloads } = ctx;
  return builds.filter((build) => {
    if (edgesOf(required(workloads, build.id)).some((edge) => ids.has(targetOf(edge)))) ids.add(build.id);
    return ids.has(build.id);
  });
}

export async function buildBatch(ctx: Context, ids: Set<string>, known: Fingerprints, initial: boolean): Promise<void> {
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
        const after = new Map<string, string>();
        let success = true;
        const release = await outputTransaction(root, selected.flatMap((build) => build.outputs), join(tmp, 'build-backup'),
          async (stage) => {
            for (const { id } of selected) {
              const workload = required(workloads, id);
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
            ctx.lastBuild.set(build.id, required(after, build.id));
            if (!initial) for (const id of build.consumers ?? []) pendingRestarts.add(id);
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
    if (!(error instanceof RunError)) throw error;
    ctx.buildFailure = error;
    run.emit('build', { phase: 'finish', builds: built, outcome: signal.aborted ? 'cancelled' : 'failed', code: failureCode(error) });
    if (initial && error.code !== 'BUILD_FAILED') throw error;
    for (const { id } of selected) {
      failedBuilds.add(id);
      if (error.code !== 'BUILD_BUSY') ctx.lastBuild.set(id, required(known, id));
    }
    const dependent = selected.find(({id, consumers}) =>
      jobStates.get(id)?.status !== 'succeeded' && consumers?.length)?.consumers?.[0];
    if (initial && dependent) throw problem('DEPENDENCY_FAILED', dependent);
  }
}

async function restartPending(ctx: Context): Promise<void> {
  const { reloadClosure, pendingRestarts, live, endpoints, fixtures } = ctx;
  const restarting = reloadClosure(pendingRestarts);
  const previousPorts = new Map<string, number | undefined>();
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
  for (const workload of restarting) await awaitReadiness(ctx, workload, required(live, workload.id));
  pendingRestarts.clear();
}

export async function reload(ctx: Context): Promise<void> {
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
