import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DiscoveryError } from '../errors.ts';
import { openRunStore } from '../store/index.ts';
import { withApprovedPlan } from '../trust/index.ts';
import { callControl } from './control.js';
import { RunError } from './errors.ts';
import { releaseVolume } from './volume-registry.ts';
import { createEvents, runEmitter } from './events.ts';
import { isProcessIdentity, marks, runVersion, scopedTree, selectRun } from './store.ts';
import { launchContainers } from './containers.js';
import { openEventLog, openRunLog } from './logs.js';
import { reopenProvider, supports } from './providers.js';

import { checkEngine, expectedFor, issue, journalController, matches, move } from './controller.ts';

const drainTimeout = 2_000;

export async function superviseRun(options, authority, {
  store: path, engine, processes, clock = Date.now, managed = false, preflight, createStore = false, events: observers,
}, effect) {
  return withApprovedPlan(options, authority, async ({ plan, executables, plugins, mounts, imageGrants }) => {
    const prepared = await preflight?.(plan, executables, mounts);
    const { root: tree, git } = plan.inventory.tree;
    const grantStore = await realpath(authority.grantStore);
    const store = await openRunStore(path, {
      initialize: true, create: createStore, roots: [tree, git?.commonDir, grantStore].filter(Boolean),
    });
    const createdAt = clock();
    const { ttlSeconds, expireWhenTreeVanishes } = plan.instance;
    const record = {
      version: runVersion, id: randomUUID(), storeId: store.id, generation: randomUUID(), tree,
      revision: git?.revision ?? null, createdAt, expiresAt: ttlSeconds === undefined ? null : createdAt + ttlSeconds * 1000,
      expireWhenTreeVanishes, status: 'starting', engine: null, resources: [], processes: [],
    };
    // The instance behind each port, as this machine resolved it. Cleanup reopens it from here.
    if (authority.providers) record.providers = authority.providers;
    if (managed) record.managed = true;
    return store.lock(record.id, async () => {
      await store.save(record);
      const events = createEvents();
      if (observers) events.subscribe(observers.publish);
      const emit = runEmitter(events, record, clock);
      const controller = journalController(store, record, engine, emit, plan);
      let log;
      let eventLog;
      try {
        if (managed) {
          log = openRunLog(controller.run.logPath);
          eventLog = openEventLog(store.eventsPath(record.id));
          events.subscribe(eventLog.append);
          await mkdir(controller.run.workPath, { mode: 0o700 });
        }
        emit('status', { from: null, to: 'starting', reason: null });
        const result = await effect({ plan, executables, plugins, imageGrants, run: controller.run, prepared, log });
        await controller.close();
        if (managed) return await reconcile(store, record, { engine, processes, emit, sender: true });
        await move(store, record, 'unknown', emit);
        return { record, result };
      } catch (error) {
        await controller.close().catch(() => {});
        const failure = error instanceof RunError || error instanceof DiscoveryError
          ? error : new RunError('RUN_START_FAILED', 'The run stopped during startup.');
        try {
          const { issues } = await reconcile(store, record, { engine, processes, emit, sender: true }, 'failed');
          failure.issues = issues;
        } catch {
          failure.issues = [issue('REMOVE_FAILED')];
        }
        failure.runId = record.id;
        if (record.summary?.seeds) failure.seeds = record.summary.seeds;
        if (managed) failure.log = controller.run.logPath;
        throw failure;
      } finally {
        log?.close();
        eventLog?.close();
      }
    }, true);
  });
}

export function startDockerRun(options, authority, runtime) {
  return superviseRun(options, authority, runtime, ({ plan, run }) => launchContainers(plan, run, runtime.engine));
}

// The adapter must return a handle bound to the inspected lifetime, and stop must
// use that handle or revalidate it atomically. This layer never sends a PID signal.
async function stopProcess(item, processes, directory) {
  if (!processes) return 'PROCESS_UNAVAILABLE';
  try {
    const actual = await processes.inspect(item.pid, item, directory);
    if (actual === null) return null;
    if (!isProcessIdentity(actual) || actual.handle == null) return 'PROCESS_UNAVAILABLE';
    if (item.pid !== actual.pid || item.start !== actual.start) return 'PROCESS_IDENTITY_CHANGED';
    await processes.stop(actual.handle);
    return null;
  } catch {
    return 'PROCESS_UNAVAILABLE';
  }
}

// Cleanup by down or gc continues the event log of a managed run when it has one.
async function reconcile(store, record, runtime, complete) {
  if (runtime.emit || !record.managed || record.status === 'stopped') return drain(store, record, runtime, complete);
  const events = createEvents();
  const log = openEventLog(store.eventsPath(record.id), false);
  if (log) events.subscribe(log.append);
  try {
    return await drain(store, record, { ...runtime, emit: runEmitter(events, record, runtime.clock) }, complete);
  } finally {
    log?.close();
  }
}

// Settles a create whose reply never arrived. The intent's marks name one object and no other, so the
// lookup can only confirm this intent. One exact match is adopted, none closes the intent, and any
// other answer leaves it uncertain. Nothing else is ever looked up by marks. The command that sent
// the create never closes it: its request may still be in flight.
async function settleIntent(store, record, resource, engine, mayClose) {
  const labels = marks(record, resource);
  let found;
  try {
    found = await engine.find(resource.kind, labels);
  } catch {
    return 'uncertain';
  }
  if (!Array.isArray(found)) return 'uncertain';
  if (!found.length) {
    if (!mayClose) return 'uncertain';
    record.resources.splice(record.resources.indexOf(resource), 1);
    await store.save(record);
    return 'closed';
  }
  const [{ id, stamp } = {}] = found;
  if (found.length !== 1 || typeof id !== 'string' || !id || (stamp !== undefined && typeof stamp !== 'string') ||
      !matches({ id, stamp, labels }, found[0]) || record.resources.some((item) => item.id === id)) return 'uncertain';
  Object.assign(resource, { id, ...(stamp !== undefined && { stamp }), state: 'recorded' });
  await store.save(record);
  return 'adopted';
}

async function drain(store, record, { engine, processes, emit, sender = false }, complete = 'stopped') {
  const issues = [];
  if (record.status === 'stopped') return { record, issues };
  await move(store, record, 'stopping', emit);
  if (record.managed) {
    try { await store.removeIdentities(record.id); }
    catch { issues.push(issue('REMOVE_FAILED')); }
  }

  for (const item of record.processes.toReversed()) {
    if (item.state === 'removed') continue;
    const failure = await stopProcess(item, processes, record.managed ? store.workPath(record.id) : undefined);
    if (failure) {
      issues.push(issue(failure, { pid: item.pid }));
      continue;
    }
    item.state = 'removed';
    await store.save(record);
  }

  const resources = record.resources.filter(({ state }) => state !== 'removed').toReversed();
  const lookup = supports(engine, 'find');
  const engineProblem = resources.some(({ id }) => id) || (lookup && resources.length) ? await checkEngine(record, engine) : null;
  if (engineProblem) issues.push(engineProblem);
  for (const resource of resources) {
    const { kind, logical } = resource;
    if (!resource.id) {
      const settled = lookup && !engineProblem ? await settleIntent(store, record, resource, engine, !sender) : 'uncertain';
      if (settled === 'uncertain') issues.push(issue('CREATION_UNCERTAIN', { kind, logical, name: resource.name }));
      if (settled !== 'adopted') continue;
    }
    const { id } = resource;
    if (engineProblem) continue;
    const expected = expectedFor(record, resource);
    try {
      const live = await engine.inspect(kind, id);
      if (live !== null) {
        if (!live || !matches(expected, live)) {
          issues.push(issue('OWNERSHIP_MISMATCH', { kind, id }));
          continue;
        }
        await engine.remove(kind, id, expected);
      }
    } catch (error) {
      const code = ['ENGINE_UNAVAILABLE', 'OWNERSHIP_MISMATCH'].includes(error.code) ? error.code : 'REMOVE_FAILED';
      issues.push(issue(code, { kind, id }));
      continue;
    }
    resource.state = 'removed';
    await store.save(record);
  }
  if (!issues.length) {
    for (const key of record.volumeKeys ?? []) {
      try {
        await store.withVolume(key, (journal) => releaseVolume(journal, record.id));
      } catch {
        issues.push(issue('REMOVE_FAILED', { kind: 'volume-lease' }));
      }
    }
  }
  if (record.managed && !issues.length) {
    const work = store.workPath(record.id);
    const backup = join(work, 'tmp', 'build-backup');
    const pending = await lstat(join(backup, 'pending.json')).then(() => true, (error) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (pending) issues.push(issue('BUILD_RESTORE_PENDING', { backup }));
    else await rm(work, { recursive: true, force: true });
  }
  await move(store, record, issues.length ? 'stopping' : complete, emit, issues[0]?.code);
  return { record, issues };
}

// Cleanup follows the journal, not today's settings: it reopens the providers the run recorded. A
// runtime the caller hands in is an explicit override. `legacy` supplies the runtimes for a record
// written before providers were journaled. The engine identity is checked before anything is removed.
async function withRecorded(record, { engine, processes, registry, legacy }, effect) {
  const recorded = record.providers ?? {};
  const opened = [];
  const open = (port) => {
    const runtime = reopenProvider(recorded[port], registry);
    if (runtime) opened.push(runtime);
    return runtime;
  };
  try {
    const old = (engine === undefined && !recorded.runtime) || (processes === undefined && !recorded.processes)
      ? await legacy?.() : undefined;
    return await effect({
      engine: engine ?? (recorded.runtime ? open('runtime') : old?.engine),
      processes: processes ?? (recorded.processes ? open('processes') : old?.processes),
    });
  } finally {
    for (const runtime of opened) runtime.close?.();
  }
}

export async function downRun({ store: path, tree: input, id: requested, ...providers }) {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: [tree] });
  const record = await selectRun(store, tree, requested);
  const { id } = record;
  const drain = () => store.lock(id, async () => {
    const current = await store.read(id);
    return withRecorded(current, providers, (runtime) => reconcile(store, current, runtime));
  });
  try {
    return await drain();
  } catch (error) {
    if (error.code !== 'RUN_BUSY' || !record.managed) throw error;
  }
  // A live supervisor holds the lock. Ask it to stop over its control endpoint. Without an authenticated
  // acceptance in time, leave the stop file it also watches. Either way the wait below is the same.
  const deadline = Date.now() + 20_000;
  const accepted = await callControl(store, record, 'drain', drainTimeout)
    .then(({ statusCode, result }) => statusCode === 200 && result.accepted === true, () => false);
  if (!accepted) await store.requestStop(id);
  while (true) {
    try {
      return await drain();
    } catch (error) {
      if (error.code !== 'RUN_BUSY' || Date.now() >= deadline) throw error;
    }
    await delay(100);
  }
}

async function isDead(record, { engine, processes, workPath }) {
  const children = record.processes.filter(({ state }) => state === 'recorded');
  const containers = record.resources.filter(({ kind, state }) => kind === 'container' && state !== 'removed');
  if (children.length + containers.length === 0) return false;
  try {
    for (const child of children) {
      const live = await processes?.inspect(child.pid, child, record.managed ? workPath?.(record.id) : undefined);
      if (live !== null && (!isProcessIdentity(live) || live.pid !== child.pid || child.start === live.start)) return false;
    }
    if (containers.length && await checkEngine(record, engine)) return false;
    for (const resource of containers) {
      if (!resource.id) return false;
      const live = await engine.inspect('container', resource.id);
      if (live !== null && (!live || !matches(expectedFor(record, resource), live) ||
          (live.active ?? live.running) !== false)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function eligible(record, clock, runtime) {
  if (record.status === 'stopped') return null;
  if (record.status === 'stopping') return 'pending';
  if (record.status === 'failed') return 'failed';
  const expiry = await expiryReason(record, clock);
  if (expiry) return expiry;
  if (record.status === 'starting') return 'interrupted';
  if (await isDead(record, runtime)) return 'dead';
  return null;
}

async function expiryReason(record, clock) {
  if (record.expiresAt !== null && record.expiresAt <= clock()) return 'expired';
  if (record.expireWhenTreeVanishes) {
    try {
      await stat(record.tree);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) return 'tree-vanished';
      throw error;
    }
  }
  return null;
}

export async function collectRuns({ store: path, tree: input, apply = false, clock = Date.now, ...providers }) {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: [tree] });
  const report = { version: runVersion, apply, candidates: [], results: [] };
  for (const id of await store.ids()) {
    try {
      if ((await store.read(id)).tree !== tree) continue;
      await store.lock(id, async () => {
        const record = await store.read(id);
        if (record.status === 'stopped') return;
        await withRecorded(record, providers, async (opened) => {
          const runtime = { ...opened, clock, workPath: store.workPath };
          const reason = await eligible(record, clock, runtime);
          if (!reason) return;
          report.candidates.push({ id, reason });
          if (apply) report.results.push(await reconcile(store, record, runtime));
        });
      });
    } catch (error) {
      if (error.code === 'RUN_BUSY') {
        const active = await store.read(id);
        const reason = active.managed && await expiryReason(active, clock);
        if (!reason) continue;
        report.candidates.push({ id, reason });
        if (!apply) continue;
        try {
          report.results.push(await downRun({ store: path, tree, id, ...providers }));
          continue;
        } catch (downError) {
          error = downError;
        }
      }
      report.results.push({ id, issues: [{ code: error.code ?? 'RUN_FAILED', message: 'Could not read or reconcile this run.' }] });
    }
  }
  return report;
}
