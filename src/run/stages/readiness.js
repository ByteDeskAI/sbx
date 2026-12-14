import { lstat, realpath, rm } from 'node:fs/promises';
import { loadFixture } from '../exports.ts';
import { ownershipCode } from '../ownership.ts';
import { edgesOf, targetOf } from '../preflight.ts';
import { probeEndpoint, problem, untilReady } from '../probes.ts';
import { retire, startProcess, waitCommand } from './commands.js';
import { evidenceLifetime, timeout } from './context.js';
import { startNative } from './start.js';

// How old a successful ownership observation may be. Supervision renews it well inside the time a
// forwarded request accepts, so requests seldom wait for a lookup.
const supervisionAge = 1_000;

export async function awaitReadiness(ctx, workload, current) {
  const { clock, signal, fixtures, run } = ctx;
  if (current.readyAt !== undefined && clock() - current.readyAt < evidenceLifetime && !current.child?.result &&
      !await nativeOwnershipFailure(ctx, workload.id, current, supervisionAge)) return;
  while (true) {
    try {
      await untilReady((probeSignal) => inspect(ctx, workload, current, probeSignal), workload.id, signal,
        timeout(workload.probe?.timeoutMs, 5_000));
      if (current.exports && !fixtures.has(workload.id)) {
        fixtures.set(workload.id, await loadFixture(current.exports, workload, signal,
          AbortSignal.any([signal, AbortSignal.timeout(timeout(workload.probe?.timeoutMs, 5_000))])));
      }
      if (current.readyAt === undefined) run.emit('probe', { step: workload.id, outcome: 'ready' });
      current.readyAt = clock();
      return;
    } catch (error) {
      // Exit 98 requests a fresh port only before an endpoint has been verified.
      if (!current.triedPorts?.size || current.triedPorts.size >= 3 || current.readyAt !== undefined ||
          error.code !== 'WORKLOAD_EXITED' || error.exitCode !== 98) {
        if (!signal.aborted) run.emit('probe', { step: workload.id, outcome: 'failed', code: error.code });
        throw error;
      }
      await retire(ctx, current.child);
      if (current.exports) await rm(current.exports.directory, { recursive: true, force: true });
      await startNative(ctx, workload, current);
    }
  }
}

export function inspectPublication(ctx, id, current, health) {
  const { run, endpoints, engine } = ctx;
  return run.inspectResource('container', current.id, (expected, summary) => {
    const currentPorts = (summary.ports ?? []).filter(({ PublicPort }) => PublicPort !== undefined);
    const published = endpoints.get(id) ?? [];
    // A forwarded endpoint is sbx's own process, so the engine reports no publication to compare.
    if (!current.forwards && summary.running && (currentPorts.length !== published.length || published.some((binding) =>
      !currentPorts.some((port) => binding.port === port.PublicPort && binding.host === port.IP &&
        binding.target === port.PrivatePort && binding.protocol === port.Type)))) {
      return { changedPublication: true };
    }
    return health && summary.running ? engine.state(current.id, expected) : summary;
  });
}

export async function inspect(ctx, workload, current, attempt) {
  const { values, signal } = ctx;
  const { id, probe } = workload;
  if (current.child?.result) {
    return problem('WORKLOAD_EXITED', id, current.child.result.code);
  }
  if (current.id) {
    const health = probe?.kind === 'argv' || probe && !probe.kind && !probe.disabled && probe.test?.[0] !== 'NONE';
    const visible = await inspectPublication(ctx, id, current, health);
    if (!visible || visible.changedPublication) return problem('RESOURCE_MISSING', id);
    if (!visible.running) return problem('WORKLOAD_EXITED', id, visible.exitCode);
    if (health && visible.health !== 'healthy') return problem('PROBE_FAILED', id);
    if (current.forwards) await ctx.containers.restore(current.id, current.forwards);
  }
  const ownership = await nativeOwnershipFailure(ctx, id, current,
    current.readyAt === undefined ? 0 : supervisionAge);
  if (ownership) return ownership;
  if (current.child || ['http', 'tcp'].includes(probe?.kind)) {
    const failure = await probeEndpoint(workload, current, values, attempt);
    if (failure) return problem(failure, id);
  }
  if (probe?.kind === 'argv' && current.child) {
    let result;
    try {
      const child = await startProcess(ctx, workload, 'probe', values.argv(probe.argv, workload), current.settings, attempt);
      result = await waitCommand(ctx, child, timeout(probe.timeoutMs, 1_000), attempt);
    } catch {
      signal.throwIfAborted();
    }
    if (result?.code !== 0) return problem('PROBE_FAILED', id);
  }
  if (current.child?.result) return problem('WORKLOAD_EXITED', id, current.child.result.code);
  return null;
}

export async function nativeOwnershipFailure(ctx, id, current, maxAge = 0) {
  const { verifyListener, signal } = ctx;
  // A native workload owns its endpoint. A forwarded endpoint belongs to the forwarder that sbx started.
  const owners = current.child && current.endpoint ? [[current.child, current.endpoint.port]]
    : (current.forwards ?? []).map(({ child, port }) => [child, port]);
  if (!owners.length) return;
  try {
    const owned = await Promise.all(owners.map(([child, port]) => verifyListener(child, port, signal, maxAge)));
    if (owned.every(Boolean)) {
      current.ownershipFailure = undefined;
      return;
    }
    current.ownershipFailure = problem(ownershipCode, id);
  } catch {
    current.ownershipFailure = Object.assign(problem(ownershipCode, id), { unavailable: true });
  }
  return current.ownershipFailure;
}

export async function health(ctx) {
  const { outputs, run, live, workloads, signal } = ctx;
  try {
    if (ctx.buildGeneration) {
      for (const path of outputs) {
        const info = await lstat(path).catch((error) => {
          if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
        });
        if (!info || !info.isFile() && !info.isDirectory() || await realpath(path) !== path) {
          return problem('RESOURCE_MISSING', 'build-output');
        }
      }
    }
    for (const { kind, id } of run.resources()) {
      if (kind === 'container') continue;
      if (!await run.inspectResource(kind, id)) return problem('RESOURCE_MISSING', kind);
    }
    const failures = await Promise.all([...live].map(([id, current]) => inspect(ctx, workloads.get(id), current,
      AbortSignal.any([signal, AbortSignal.timeout(timeout(workloads.get(id).probe?.timeoutMs, 1_000))]))));
    return failures.find(Boolean);
  } catch (error) {
    if (signal.aborted) return null;
    return problem('RESOURCE_UNKNOWN', error.step);
  }
}

export async function checkDependencies(ctx, workload) {
  const { jobStates, live, workloads } = ctx;
  for (const edge of edgesOf(workload)) {
    const id = targetOf(edge);
    const job = jobStates.get(id);
    if (job) {
      if (!['succeeded', 'skipped'].includes(job.status)) throw problem('DEPENDENCY_FAILED', workload.id);
      continue;
    }
    const provider = live.get(id);
    if (!provider) throw problem('RESOURCE_MISSING', workload.id);
    if (edge.condition === 'healthy' || workload.references.includes(edge)) {
      await awaitReadiness(ctx, workloads.get(id), provider);
    }
  }
}
