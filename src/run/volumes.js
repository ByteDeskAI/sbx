import { lstat } from 'node:fs/promises';
import { defaultRunStore } from '../stores.js';
import { openRunStore } from '../store/index.js';
import { engineFlags, resolveProviders } from '../wiring/index.js';
import { readOverlay } from '../plan/config.js';
import { RunError } from './errors.ts';
import { scopedTree } from './store.js';
import { volumeIntent, verifyVolume, volumeKey } from './volume-registry.ts';

/**
 * @typedef {import('./volume-registry.ts').VolumeRecord} VolumeRecord
 * @typedef {{tree?:string, profile?:string, 'run-store'?:string, 'docker-socket'?:string, confirm?:string}} VolumeOptions
 * @typedef {{source:string, id:string, profile:string|null, lease:string|null, state:'pending'|'retained'|'attached'}} VolumeSummary
 * @typedef {{version:1, volumes:VolumeSummary[], removed?:string}} VolumeReport
 * @typedef {{values:VolumeOptions, positionals:['ls'|'inspect'|'rm', string?]}} VolumeCommand
 */

/** @param {VolumeRecord} record @returns {VolumeSummary} */
function summary({ source, profile, id, lease, stamp }) {
  return { source, profile, id, lease, state: lease ? 'attached' : stamp ? 'retained' : 'pending' };
}

/** @param {VolumeCommand} command @returns {Promise<VolumeReport>} */
export async function manageVolumes({ values, positionals: [action, source] }) {
  const tree = await scopedTree(values.tree);
  const path = values['run-store'] ?? defaultRunStore();
  if (action === 'ls' && values['run-store'] === undefined) {
    try { await lstat(path); }
    catch (error) {
      if (error.code === 'ENOENT') return { version: 1, volumes: [] };
      throw error;
    }
  }
  const store = await openRunStore(path, { roots: [tree] });
  if (!store.id || action === 'ls') {
    if (action !== 'ls') throw new RunError('VOLUME_UNKNOWN', 'No volume has been recorded.');
    /** @type {VolumeSummary[]} */
    const volumes = [];
    for (const key of await store.volumeKeys()) {
      const entry = await store.withVolume(key, (journal) => journal.read());
      if (entry?.tree === tree && (!values.profile || entry.profile === values.profile)) volumes.push(summary(entry));
    }
    return { version: 1, volumes };
  }
  if (!source) throw new RunError('VOLUME_UNKNOWN', 'Name one volume.');
  const profile = values.profile ?? (await readOverlay(tree, undefined, { check: false })).data.defaultProfile ?? null;
  const providers = await resolveProviders({ tree, profile: profile ?? undefined, flags: engineFlags(values) });
  if (providers.runtime.instance.type !== 'docker') throw new RunError('PROVIDER_CAPABILITY', 'Select a Docker runtime.');
  const engine = providers.open('runtime');
  if (!engine) throw new RunError('ENGINE_SOCKET_REQUIRED', 'Select a Docker socket.');
  try {
    const identity = await engine.identify();
    const key = volumeKey({ store: store.id, tree, source, profile, engine: identity });
    if (!(await store.volumeKeys()).includes(key)) throw new RunError('VOLUME_UNKNOWN', 'No matching volume was recorded.');
    return await store.withVolume(key, async (journal) => {
      const record = await journal.read();
      if (!record?.stamp) throw new RunError('VOLUME_UNCERTAIN', 'Creation is unconfirmed.');
      const { name, marks } = volumeIntent(record);
      verifyVolume(record, await engine.inspect('volume', name));
      if (action === 'inspect') return { version: 1, volumes: [summary(record)] };
      if (action !== 'rm' || values.confirm !== record.id) {
        throw new RunError('VOLUME_CONFIRM', 'Confirm the exact volume ID returned by inspect.');
      }
      if (record.lease) throw new RunError('VOLUME_BUSY', 'A run still holds this volume.');
      if (await engine.identify() !== identity) throw new RunError('ENGINE_CHANGED', 'The volume engine changed.');
      await engine.remove('volume', name, { id: name, labels: marks, stamp: record.stamp });
      if (await engine.inspect('volume', name) !== null) throw new RunError('REMOVE_FAILED', 'Volume removal is unconfirmed.');
      await journal.forget();
      return { version: 1, volumes: [], removed: record.id };
    });
  } finally {
    engine.close();
  }
}
