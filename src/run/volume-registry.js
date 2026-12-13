import { uuidPattern as uuid, volumeId } from '../domain/identity.ts';
import { randomUUID } from 'node:crypto';
import { RunError } from './errors.ts';
import { digest } from '../trust/identity.js';

/**
 * @typedef {{store: string, tree: string, profile: string|null, engine: string, source: string}} VolumeScope
 * @typedef {VolumeScope & {version: 1, id: string, generation: string, stamp: string|null, lease: string|null}} VolumeRecord
 * @typedef {{id: string, stamp?: string, labels: Record<string,string>}} VolumeIdentity
 * @typedef {{name: string, marks: Record<string,string>}} VolumeIntent
 * @typedef {{inspect: (name: string) => Promise<VolumeIdentity|null>,
 *   create: (intent: VolumeIntent) => Promise<{id: string, stamp?: string}>}} VolumeBackend
 * @typedef {{read: () => Promise<VolumeRecord|null>, save: (record: VolumeRecord) => Promise<void>, forget: () => Promise<void>}} VolumeJournal
 */

const mismatch = () => new RunError('VOLUME_MISMATCH', 'The persistent volume identity could not be verified.');

/** @param {VolumeScope} scope @returns {string} */
export function volumeKey({ store, tree, profile, engine, source }) {
  if (!uuid.test(store) || !tree.startsWith('/') || !engine || typeof engine !== 'string' ||
      (profile !== null && typeof profile !== 'string') || !/^[\w.-]+$/.test(source)) throw mismatch();
  return digest({ store, tree, profile, engine, source });
}

/** @param {VolumeRecord} record @returns {VolumeIntent} */
export function volumeIntent(record) {
  return {
    name: `workbench-run-${record.id}-${record.generation}`,
    marks: {
      'io.sandbox.store': record.store, 'io.sandbox.volume': record.id,
      'io.sandbox.generation': record.generation, 'io.sandbox.scope': volumeKey(record),
    },
  };
}

/** @param {string} key @param {VolumeRecord} record @returns {VolumeRecord} */
export function validateVolume(key, record) {
  if (record?.version !== 1 || !volumeId.accepts(record.id) || !uuid.test(record.generation) ||
      !(record.lease === null || uuid.test(record.lease)) ||
      !(record.stamp === null || (typeof record.stamp === 'string' && record.stamp.length > 0)) ||
      volumeKey(record) !== key) throw mismatch();
  return record;
}

/** @param {VolumeRecord} record @param {VolumeIdentity|null} actual @returns {string} */
export function verifyVolume(record, actual) {
  const { name, marks } = volumeIntent(record);
  if (!actual || actual.id !== name || typeof actual.stamp !== 'string' || !actual.stamp ||
      (record.stamp !== null && record.stamp !== actual.stamp) ||
      !Object.entries(marks).every(([key, value]) => actual.labels?.[key] === value)) throw mismatch();
  return actual.stamp;
}

/**
 * Called under the volume lock. An interrupted create can be adopted only by exact identity.
 * Missing data is never replaced, even if an engine lost its response to the original create.
 * @param {VolumeJournal} journal @param {VolumeScope} scope @param {string} run
 * @param {VolumeBackend} backend @returns {Promise<VolumeRecord>}
 */
export async function acquireVolume(journal, scope, run, backend) {
  if (!uuid.test(run)) throw mismatch();
  const key = volumeKey(scope);
  const previous = await journal.read();
  if (previous) {
    validateVolume(key, previous);
    if (previous.lease && previous.lease !== run) throw new RunError('VOLUME_BUSY', 'Another run holds the volume.');
  }
  /** @type {VolumeRecord} */
  const record = previous ?? {
    ...scope, version: 1, id: randomUUID(), generation: randomUUID(), stamp: null, lease: null,
  };
  const intent = volumeIntent(record);
  if (!previous) {
    await journal.save(record);
    const created = await backend.create(intent);
    if (created.id !== intent.name || !created.stamp) throw mismatch();
    record.stamp = created.stamp;
  }
  record.stamp = verifyVolume(record, await backend.inspect(intent.name));
  record.lease = run;
  await journal.save(record);
  return record;
}

/**
 * Only a reconciler that has retired every workload may release its lease.
 * @param {VolumeJournal} journal @param {string} run @returns {Promise<void>}
 */
export async function releaseVolume(journal, run) {
  const record = await journal.read();
  if (record?.lease === run) await journal.save({ ...record, lease: null });
}
