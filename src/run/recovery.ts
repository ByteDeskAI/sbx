import { lstat, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { checkEngine, expectedFor, issue, matches, move, type Issue } from './controller.ts';
import type { DockerApi } from './docker-contracts.ts';
import type { ProcessAdapter } from './processes.ts';
import { createEvents, runEmitter, type Emit } from './events.ts';
import { isProcessIdentity, marks, type ProcessRecord, type ResourceRecord, type RunRecord, type RunStore } from './journal.ts';
import { openEventLog } from './logs.js';
import { supports } from './providers.js';
import { releaseVolume } from './volume-registry.ts';

export interface RecoveryEngine extends Pick<DockerApi, 'identify' | 'inspect' | 'remove'>, Partial<Pick<DockerApi, 'find'>> {
  capabilities?(): readonly string[];
}
type ProcessRecovery = Pick<ProcessAdapter, 'inspect' | 'stop'>;
type Clock = () => number;
export interface Recovery {
  engine?: RecoveryEngine | undefined;
  processes?: ProcessRecovery | undefined;
  clock?: Clock;
  sender?: boolean;
  emit?: Emit;
  workPath?: RunStore['workPath'];
}
export interface Resolution { record: RunRecord; issues: Issue[] }
type Completion = 'stopped' | 'failed';
type Expiry = 'expired' | 'tree-vanished';
export type Reason = Expiry | 'pending' | 'failed' | 'interrupted' | 'dead';
type Settlement = 'closed' | 'uncertain' | Extract<ResourceRecord, {id: string}>;

export function failureCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}

// The adapter must return a handle bound to the inspected lifetime, and stop must
// use that handle or revalidate it atomically. This layer never sends a PID signal.
async function stopProcess(item: ProcessRecord, processes: ProcessRecovery | undefined,
  directory?: string): Promise<Issue['code'] | null> {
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
export async function reconcile(store: RunStore, record: RunRecord, runtime: Recovery,
  complete?: Completion): Promise<Resolution> {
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
async function settleIntent(store: RunStore, record: RunRecord, resource: ResourceRecord,
  engine: RecoveryEngine, mayClose: boolean): Promise<Settlement> {
  if (!engine.find) return 'uncertain';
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
  const match = found[0];
  if (found.length !== 1 || !match) return 'uncertain';
  const { id, stamp } = match;
  const identity = { id, ...(stamp !== undefined && { stamp }) };
  if (typeof id !== 'string' || !id || (stamp !== undefined && typeof stamp !== 'string') ||
      !matches({ ...identity, labels }, match) || record.resources.some((item) => item.id === id)) return 'uncertain';
  const adopted: Settlement = { ...resource, ...identity, state: 'recorded' };
  record.resources[record.resources.indexOf(resource)] = adopted;
  await store.save(record);
  return adopted;
}

async function drain(store: RunStore, record: RunRecord, { engine, processes, emit, sender = false }: Recovery,
  complete: Completion = 'stopped'): Promise<Resolution> {
  const issues: Issue[] = [];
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
  for (let resource of resources) {
    const { kind, logical } = resource;
    if (resource.state === 'intent') {
      const settled = engine && lookup && !engineProblem ? await settleIntent(store, record, resource, engine, !sender) : 'uncertain';
      if (settled === 'uncertain') issues.push(issue('CREATION_UNCERTAIN', { kind, logical, name: resource.name }));
      if (typeof settled === 'string') continue;
      resource = settled;
    }
    const { id } = resource;
    if (engineProblem || !engine) continue;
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
      const failure = failureCode(error);
      const code = failure === 'ENGINE_UNAVAILABLE' || failure === 'OWNERSHIP_MISMATCH' ? failure : 'REMOVE_FAILED';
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
    const pending = await lstat(join(backup, 'pending.json')).then(() => true, (error: unknown) => {
      if (failureCode(error) === 'ENOENT') return false;
      throw error;
    });
    if (pending) issues.push(issue('BUILD_RESTORE_PENDING', { backup }));
    else await rm(work, { recursive: true, force: true });
  }
  await move(store, record, issues.length ? 'stopping' : complete, emit, issues[0]?.code);
  return { record, issues };
}

async function isDead(record: RunRecord, { engine, processes, workPath }: Recovery): Promise<boolean> {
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
      if (!resource.id || !engine) return false;
      const live = await engine.inspect('container', resource.id);
      if (live !== null && (!live || !matches(expectedFor(record, resource), live) ||
          (live.active ?? live.running) !== false)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function eligible(record: RunRecord, clock: Clock, runtime: Recovery): Promise<Reason | null> {
  if (record.status === 'stopped') return null;
  if (record.status === 'stopping') return 'pending';
  if (record.status === 'failed') return 'failed';
  const expiry = await expiryReason(record, clock);
  if (expiry) return expiry;
  if (record.status === 'starting') return 'interrupted';
  if (await isDead(record, runtime)) return 'dead';
  return null;
}

export async function expiryReason(record: RunRecord, clock: Clock): Promise<Expiry | null> {
  if (record.expiresAt !== null && record.expiresAt <= clock()) return 'expired';
  if (record.expireWhenTreeVanishes) {
    try {
      await stat(record.tree);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(failureCode(error) ?? '')) return 'tree-vanished';
      throw error;
    }
  }
  return null;
}
