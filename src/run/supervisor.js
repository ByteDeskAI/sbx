import { randomUUID } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { DiscoveryError } from '../errors.ts';
import { openRunStore } from '../store/index.ts';
import { withApprovedPlan } from '../trust/index.ts';
import { callControl } from './control.js';
import { RunError } from './errors.ts';
import { eligible, expiryReason, reconcile } from './recovery.ts';
import { createEvents, runEmitter } from './events.ts';
import { runVersion, scopedTree, selectRun } from './store.ts';
import { launchContainers } from './containers.js';
import { openEventLog, openRunLog } from './logs.js';
import { reopenProvider } from './providers.js';

import { issue, journalController, move } from './controller.ts';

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
