import type { Visible, Problem } from './contracts.ts';
import type { ProcessHandle } from '../processes.ts';
import { RunError } from '../errors.ts';
import { failureCode } from '../recovery.ts';
import type { Context, Workload, Current } from './contracts.ts';
import { lstat, realpath, rm } from 'node:fs/promises';
import { loadFixture } from '../exports.ts';
import { ownershipCode } from '../ownership.ts';
import { edgesOf, targetOf } from '../preflight.ts';
import { compiled, probeEndpoint, problem, untilReady } from '../probes.ts';
import { retire, startProcess, waitCommand } from './commands.ts';
import { evidenceLifetime, required, timeout } from './context.ts';
import { startNative } from './start.ts';

// How old a successful ownership observation may be. Supervision renews it well inside the time a
// forwarded request accepts, so requests seldom wait for a lookup.
const supervisionAge = 1_000;

export async function awaitReadiness(ctx: Context, workload: Workload, current: Current): Promise<void> {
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
      if (!(error instanceof RunError)) throw error;
      if (!current.triedPorts?.size || current.triedPorts.size >= 3 || current.readyAt !== undefined ||
          error.code !== 'WORKLOAD_EXITED' || error.exitCode !== 98) {
        if (!signal.aborted) run.emit('probe', { step: workload.id, outcome: 'failed', code: failureCode(error) });
        throw error;
      }
      await retire(ctx, current.child);
      if (current.exports) await rm(current.exports.directory, { recursive: true, force: true });
      await startNative(ctx, workload, current);
    }
  }
}

interface Published { PublicPort: unknown; PrivatePort?: unknown; IP?: unknown; Type?: unknown }
export function inspectPublication(ctx: Context, id: string, current: Current, health?: boolean): Promise<Visible | null> {
  const { run, endpoints, engine } = ctx;
  const container = current.id;
  if (!container || !engine) return Promise.resolve(null);
  return run.inspectResource<Visible | null>('container', container, (expected, summary) => {
    const ports: unknown = summary.ports ?? [];
    if (!Array.isArray(ports)) return {changedPublication: true};
    const currentPorts = ports.filter((port: unknown): port is Published =>
      !!port && typeof port === 'object' && 'PublicPort' in port && port.PublicPort !== undefined);
    const published = endpoints.get(id) ?? [];
    // A forwarded endpoint is sbx's own process, so the engine reports no publication to compare.
    if (!current.forwards && summary.running && (currentPorts.length !== published.length || published.some((binding) =>
      !currentPorts.some((port) => binding.port === port.PublicPort && binding.host === port.IP &&
        binding.target === port.PrivatePort && binding.protocol === port.Type)))) {
      return { changedPublication: true };
    }
    return health && summary.running ? engine.state(container, expected) : summary;
  });
}

export async function inspect(ctx: Context, workload: Workload, current: Current, attempt: AbortSignal): Promise<Problem | null> {
  const { values, signal } = ctx;
  const { id, probe } = workload;
  if (current.child?.result) {
    return problem('WORKLOAD_EXITED', id, 'code' in current.child.result ? current.child.result.code : undefined);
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
  if (current.child || ['http', 'tcp'].includes(probe?.kind ?? '')) {
    const failure = await probeEndpoint(workload, current, values, attempt);
    if (failure) return problem(failure, id);
  }
  if (probe?.kind === 'argv' && current.child) {
    let result;
    try {
      if (!probe.argv || !compiled(probe.argv)) return problem('PROBE_FAILED', id);
      const child = await startProcess(ctx, workload, 'probe', values.argv(probe.argv, workload), current.settings, attempt);
      result = await waitCommand(ctx, child, timeout(probe.timeoutMs, 1_000), attempt);
    } catch {
      signal.throwIfAborted();
    }
    if (result?.code !== 0) return problem('PROBE_FAILED', id);
  }
  if (current.child?.result) return problem('WORKLOAD_EXITED', id, 'code' in current.child.result ? current.child.result.code : undefined);
  return null;
}

export async function nativeOwnershipFailure(ctx: Context, id: string, current: Current, maxAge = 0): Promise<Problem | undefined> {
  const { verifyListener, signal } = ctx;
  // A native workload owns its endpoint. A forwarded endpoint belongs to the forwarder that sbx started.
  const owners: [ProcessHandle, number][] = current.child && current.endpoint ? [[current.child, current.endpoint.port]]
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

export async function health(ctx: Context): Promise<Problem | null | undefined> {
  const { outputs, run, live, workloads, signal } = ctx;
  try {
    if (ctx.buildGeneration) {
      for (const path of outputs) {
        const info = await lstat(path).catch((error: unknown) => {
          if (!['ENOENT', 'ENOTDIR'].includes(failureCode(error) ?? '')) throw error;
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
    const failures = await Promise.all([...live].map(([id, current]) => inspect(ctx, required(workloads, id), current,
      AbortSignal.any([signal, AbortSignal.timeout(timeout(required(workloads, id).probe?.timeoutMs, 1_000))]))));
    return failures.find(Boolean);
  } catch (error) {
    if (signal.aborted) return null;
    return problem('RESOURCE_UNKNOWN', error instanceof RunError && error.step || 'health');
  }
}

export async function checkDependencies(ctx: Context, workload: Workload): Promise<void> {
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
      await awaitReadiness(ctx, required(workloads, id), provider);
    }
  }
}
