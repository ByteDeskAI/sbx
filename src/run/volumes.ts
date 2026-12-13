import { lstat } from 'node:fs/promises';
import { defaultRunStore } from '../stores.js';
import { openRunStore } from '../store/index.js';
import { engineFlags, resolveProviders } from '../wiring/index.ts';
import { readOverlay } from '../plan/config.ts';
import { RunError } from './errors.ts';
import { scopedTree } from './store.js';
import { volumeIntent, verifyVolume, volumeKey, type VolumeIdentity, type VolumeJournal,
  type VolumeReader, type VolumeRecord } from './volume-registry.ts';
import type { VolumeFiles } from './volume-journal.ts';

export interface VolumeOptions {
  readonly tree?: string;
  readonly profile?: string;
  readonly 'run-store'?: string;
  readonly 'docker-socket'?: string;
  readonly confirm?: string;
}

export interface VolumeCommand {
  readonly values: VolumeOptions;
  readonly positionals: readonly ['ls' | 'inspect' | 'rm', string?];
}

export interface VolumeSummary {
  readonly source: string;
  readonly id: string;
  readonly profile: string | null;
  readonly lease: string | null;
  readonly state: 'pending' | 'retained' | 'attached';
}

export interface VolumeReport {
  readonly version: 1;
  readonly volumes: VolumeSummary[];
  readonly removed?: string;
}

interface VolumeStore extends VolumeFiles {
  readonly id?: string | undefined;
}

interface VerifiedVolume extends VolumeRecord {
  readonly stamp: string;
}

interface VolumeInspector {
  identify(): Promise<unknown>;
  inspect(kind: 'volume', name: string): Promise<unknown>;
}

interface VolumeEngine extends VolumeInspector {
  remove(kind: 'volume', name: string, expected: VolumeIdentity): Promise<void>;
  close(): void;
}

// Narrow the legacy JS providers at the boundary. Inventory requires no engine.
function isVolumeStore(value: unknown): value is VolumeStore {
  return typeof value === 'object' && value !== null &&
    (!('id' in value) || value.id === undefined || typeof value.id === 'string') &&
    'volumeKeys' in value && typeof value.volumeKeys === 'function' &&
    'withVolume' in value && typeof value.withVolume === 'function';
}

function isEngine(value: unknown): value is VolumeEngine {
  return typeof value === 'object' && value !== null &&
    'identify' in value && typeof value.identify === 'function' &&
    'inspect' in value && typeof value.inspect === 'function' &&
    'remove' in value && typeof value.remove === 'function' &&
    'close' in value && typeof value.close === 'function';
}

function isIdentity(value: unknown): value is VolumeIdentity {
  return typeof value === 'object' && value !== null &&
    'id' in value && typeof value.id === 'string' && 'stamp' in value && typeof value.stamp === 'string' &&
    'labels' in value && typeof value.labels === 'object' && value.labels !== null &&
    Object.values(value.labels).every((label) => typeof label === 'string');
}

function summary({ source, profile, id, lease, stamp }: VolumeRecord): VolumeSummary {
  return { source, profile, id, lease, state: lease ? 'attached' : stamp ? 'retained' : 'pending' };
}

async function list(store: VolumeFiles<VolumeReader>, tree: string, profile?: string): Promise<VolumeReport> {
  const volumes: VolumeSummary[] = [];
  for (const key of await store.volumeKeys()) {
    const entry = await store.withVolume(key, (journal) => journal.read());
    if (entry?.tree === tree && (!profile || entry.profile === profile)) volumes.push(summary(entry));
  }
  return { version: 1, volumes };
}

async function defaultProfile(tree: string): Promise<string | null> {
  const data: unknown = (await readOverlay(tree, undefined, { check: false })).data;
  if (!data || typeof data !== 'object' || !('defaultProfile' in data) || data.defaultProfile == null) return null;
  if (typeof data.defaultProfile !== 'string') throw new RunError('VOLUME_MISMATCH', 'Invalid volume profile.');
  return data.defaultProfile;
}

async function openEngine(tree: string, profile: string | null, values: VolumeOptions): Promise<VolumeEngine> {
  const providers = await resolveProviders({ tree, ...(profile === null ? {} : { profile }), flags: engineFlags(values) });
  const { runtime } = providers;
  if (!('instance' in runtime) || !runtime.instance || typeof runtime.instance !== 'object' ||
      !('type' in runtime.instance) || runtime.instance.type !== 'docker') {
    throw new RunError('PROVIDER_CAPABILITY', 'Select a Docker runtime.');
  }
  const engine = providers.open('runtime');
  if (!isEngine(engine)) throw new RunError('ENGINE_SOCKET_REQUIRED', 'Select a Docker socket.');
  return engine;
}

async function inspect(journal: VolumeReader, engine: VolumeInspector): Promise<VerifiedVolume> {
  const record = await journal.read();
  if (!record?.stamp) throw new RunError('VOLUME_UNCERTAIN', 'Creation is unconfirmed.');
  const actual = await engine.inspect('volume', volumeIntent(record).name);
  return { ...record, stamp: verifyVolume(record, isIdentity(actual) ? actual : null) };
}

export async function manageVolumes({ values, positionals: [action, source] }: VolumeCommand): Promise<VolumeReport> {
  const tree = await scopedTree(values.tree);
  const path = values['run-store'] ?? defaultRunStore();
  if (action === 'ls' && values['run-store'] === undefined) {
    try { await lstat(path); }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { version: 1, volumes: [] };
      throw error;
    }
  }
  const store: unknown = await openRunStore(path, { roots: [tree] });
  if (!isVolumeStore(store)) throw new RunError('RUN_STORE', 'The run store cannot read persistent volumes.');
  if (action === 'ls') return list(store, tree, values.profile);
  if (!store.id) throw new RunError('VOLUME_UNKNOWN', 'No volume has been recorded.');
  if (!source) throw new RunError('VOLUME_UNKNOWN', 'Name one volume.');
  const profile = values.profile ?? await defaultProfile(tree);
  const engine = await openEngine(tree, profile, values);
  try {
    const identity = await engine.identify();
    if (typeof identity !== 'string') throw new RunError('VOLUME_MISMATCH', 'Invalid volume engine identity.');
    const key = volumeKey({ store: store.id, tree, source, profile, engine: identity });
    if (!(await store.volumeKeys()).includes(key)) throw new RunError('VOLUME_UNKNOWN', 'No matching volume was recorded.');
    return await store.withVolume(key, async (journal: VolumeJournal): Promise<VolumeReport> => {
      const record = await inspect(journal, engine);
      if (action === 'inspect') return { version: 1, volumes: [summary(record)] };
      if (action !== 'rm' || values.confirm !== record.id) {
        throw new RunError('VOLUME_CONFIRM', 'Confirm the exact volume ID returned by inspect.');
      }
      if (record.lease) throw new RunError('VOLUME_BUSY', 'A run still holds this volume.');
      if (await engine.identify() !== identity) throw new RunError('ENGINE_CHANGED', 'The volume engine changed.');
      const { name, marks } = volumeIntent(record);
      await engine.remove('volume', name, { id: name, labels: marks, stamp: record.stamp });
      if (await engine.inspect('volume', name) !== null) throw new RunError('REMOVE_FAILED', 'Volume removal is unconfirmed.');
      await journal.forget();
      return { version: 1, volumes: [], removed: record.id };
    });
  } finally {
    engine.close();
  }
}
