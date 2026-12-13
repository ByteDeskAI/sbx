import { join } from 'node:path';
import { containerLauncher } from '../containers.js';
import { forwarders } from '../forwards.js';
import { references, runtimeValues } from '../values.js';

export const evidenceLifetime = 4_000;
export const timeout = (value, fallback) => Math.min(value ?? fallback, 2 ** 31 - 1);
export const toObject = (map) => Object.fromEntries(map);

export function comparable(plan) {
  const { workloads, inputs, jobs, identities, instance, routes, checks, overlay } = plan;
  return JSON.stringify({ workloads, inputs, jobs, identities, instance, routes, checks, overlay, source: plan.inventory.source });
}

// The state that the stages of one managed run share. Every stage takes this object as its first argument.
export function createContext({ plan, executables, plugins, imageGrants, run, prepared, log }, options, authority, runtime, processes,
  verifyListener) {
  const { root, order, workloads, jobs, paths, completed, watched, outputs, reloadClosure, builds, routeTargets } = prepared;
  const { engine, clock = Date.now, onReady, pollMs = 250 } = runtime;
  const endpoints = new Map();
  const live = new Map();
  const fixtures = new Map();
  const listeners = new Map();
  const seeds = new Map();
  const jobStates = new Map([...jobs].map(([id, { status }]) => [id, { status }]));
  const values = runtimeValues(plan, workloads, endpoints, listeners, fixtures, runtime.secrets, runtime.resolvedSecrets);
  const passwords = [...Object.values(values.identities).map(({ password }) => password), ...values.secrets];
  const redact = (value) => passwords.reduce((text, password) => text.replaceAll(password, '[redacted]'), value);
  const cancel = new AbortController();
  const signal = runtime.signal ? AbortSignal.any([cancel.signal, runtime.signal]) : cancel.signal;
  // A workload that names an image plug-in gets its image from it. Every other one stays on the default source.
  const sourceFor = async (workload) => (workload.imageSource
    ? (await import('../../plugins/image.js')).pluginImageSource(workload, {
      plugins, grants: imageGrants, root, instances: authority.imageSettings, signal,
    })
    : undefined);
  const containers = containerLauncher(run, engine, values, undefined, prepared.mounts,
    forwarders({ run, engine, processes, signal }), sourceFor);
  const home = join(run.workPath, 'home');
  const tmp = join(run.workPath, 'tmp');
  const configuration = comparable(plan);
  const pins = JSON.stringify(executables);

  function carriesSensitive(data, workload) {
    return references(data).some(({ phase, field, target }) => {
      if (phase === 'identity') return field === 'password';
      if (phase === 'generated' || phase === 'secret') return true;
      if (phase === 'environment') {
        return carriesSensitive(workload.environment.find(({ key }) => key === field)?.value, workload);
      }
      if (phase !== 'output') return false;
      const provider = workloads.get(target);
      const output = provider.outputValues[field];
      return output.sensitive || carriesSensitive(output.value, provider);
    });
  }
  const privateLogs = new Set(order.filter((workload) =>
    Object.values(workload.outputValues).some(({ sensitive }) => sensitive) ||
    [...workload.environment.map(({ value }) => value), ...workload.argvData ?? [],
      ...workload.probe?.argv ?? []].some((data) => carriesSensitive(data, workload))).map(({ id }) => id));

  return {
    plan, plugins, run, log, options, authority, processes, verifyListener,
    root, order, workloads, jobs, paths, completed, watched, outputs, reloadClosure, builds, routeTargets,
    engine, clock, onReady, pollMs,
    endpoints, live, fixtures, listeners, seeds, jobStates, values, passwords, redact, containers,
    cancel, signal, home, tmp, configuration, pins, privateLogs,
    failedBuilds: new Set(), pendingRestarts: new Set(), logCursors: new Map(),
    // Stages reassign the fields below while the run is live. Read and write them on the context:
    // a copy in a local variable goes stale.
    buildGeneration: 0, buildFailure: undefined, reloadFailure: undefined, lastSummary: undefined,
    lastBuild: new Map(), lastWatch: new Map(), pendingBuild: undefined, loggedAt: 0, controlFailure: undefined,
    state: 'starting',
  };
}

const workloadSummary = (live) => toObject(new Map([...live].map(([id, current]) =>
  [id, { generation: current.generation, ...(current.child ? { pid: current.child.pid } : { id: current.id }) }])));

// What a live supervisor answers to a status request. It repeats what publish stores in the record,
// and never carries environment values, arguments, passwords or URLs.
export function liveStatus(ctx) {
  const { reason = null, step, at } = ctx.lastSummary?.evidence ?? {};
  return {
    state: ctx.signal.aborted ? 'stopping' : ctx.state, reason, step, generation: ctx.run.generation, observedAt: at,
    buildGeneration: ctx.buildGeneration, jobs: toObject(ctx.jobStates), workloads: workloadSummary(ctx.live),
  };
}

export function publish(ctx, status, reason = null, step) {
  const { clock, endpoints, listeners, run, jobStates, seeds, live } = ctx;
  const observedAt = clock();
  ctx.state = status;
  ctx.lastSummary = {
    endpoints: [...endpoints.values()].flat(),
    listeners: [...listeners.values()].map(({ id, host, port, origin }) => ({ id, host, port, origin })),
    log: run.logPath, buildGeneration: ctx.buildGeneration, jobs: toObject(jobStates),
    ...(seeds.size && { seeds: toObject(seeds) }),
    workloads: workloadSummary(live),
    evidence: { at: observedAt, validUntil: observedAt + evidenceLifetime, generation: run.generation, reason, step },
  };
  return run.update(status, ctx.lastSummary);
}

export async function captureContainerLogs(ctx, force = false) {
  const { engine, log, clock, run, privateLogs, redact, logCursors } = ctx;
  if (!engine?.logs || log.full || !force && clock() - ctx.loggedAt < 2_000) return;
  ctx.loggedAt = clock();
  for (const { kind, id, logical } of run.resources()) {
    if (kind !== 'container' || log.full || privateLogs.has(logical)) continue;
    try {
      const raw = await run.inspectResource(kind, id, (expected) => engine.logs(id, expected));
      if (!raw) continue;
      const output = redact(raw);
      const last = logCursors.get(id);
      const overlap = last ? output.lastIndexOf(last) : -1;
      const added = overlap === -1 ? output : output.slice(overlap + last.length);
      log.append(Buffer.from(added));
      const lastLine = output.lastIndexOf('\n', output.length - (output.endsWith('\n') ? 2 : 1));
      logCursors.set(id, output.slice(lastLine + 1));
    } catch {
      // Diagnostics can be unavailable when the engine or logging driver is unavailable.
    }
  }
}
