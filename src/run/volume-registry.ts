import { randomUUID } from 'node:crypto';
import { identityDecoder, runId, volumeId } from '../domain/identity.ts';
import { digest } from '../trust/identity.ts';
import { RunError } from './errors.ts';

export interface VolumeScope {
  readonly store: string;
  readonly tree: string;
  readonly profile: string | null;
  readonly engine: string;
  readonly source: string;
}

export interface VolumeRecord extends VolumeScope {
  readonly version: 1;
  readonly id: string;
  readonly generation: string;
  readonly stamp: string | null;
  readonly lease: string | null;
}

export interface VolumeIntent {
  readonly name: string;
  readonly marks: Readonly<Record<string, string>>;
}

interface CreatedVolume {
  readonly id: string;
  readonly stamp?: string;
}

export interface VolumeIdentity extends CreatedVolume {
  readonly labels: Readonly<Record<string, string>>;
}

export interface VolumeBackend {
  inspect(name: string): Promise<VolumeIdentity | null>;
  create(intent: VolumeIntent): Promise<CreatedVolume>;
}

export interface VolumeReader {
  read(): Promise<VolumeRecord | null>;
}

export interface LeaseJournal extends VolumeReader {
  save(record: VolumeRecord): Promise<void>;
}

export interface VolumeJournal extends LeaseJournal {
  forget(): Promise<void>;
}

const storeId = identityDecoder<'store'>();
const generationId = identityDecoder<'generation'>();
const mismatch = (): RunError<'VOLUME_MISMATCH'> =>
  new RunError('VOLUME_MISMATCH', 'The persistent volume identity could not be verified.');

function isScope(value: unknown): value is VolumeScope {
  return typeof value === 'object' && value !== null &&
    'store' in value && storeId.accepts(value.store) &&
    'tree' in value && typeof value.tree === 'string' && value.tree.startsWith('/') &&
    'profile' in value && (value.profile === null || typeof value.profile === 'string') &&
    'engine' in value && typeof value.engine === 'string' && value.engine.length > 0 &&
    'source' in value && typeof value.source === 'string' && /^[\w.-]+$/.test(value.source);
}

export function volumeKey(scope: VolumeScope): string {
  if (!isScope(scope)) throw mismatch();
  // Hash only the five v1 scope fields, even when given an entire record.
  const { store, tree, profile, engine, source } = scope;
  return digest({ store, tree, profile, engine, source });
}

export function volumeIntent(record: VolumeRecord): VolumeIntent {
  return {
    name: `workbench-run-${record.id}-${record.generation}`,
    marks: {
      'io.sandbox.store': record.store, 'io.sandbox.volume': record.id,
      'io.sandbox.generation': record.generation, 'io.sandbox.scope': volumeKey(record),
    },
  };
}

function isRecord(value: unknown): value is VolumeRecord {
  return isScope(value) && 'version' in value && value.version === 1 &&
    'id' in value && volumeId.accepts(value.id) &&
    'generation' in value && generationId.accepts(value.generation) &&
    'lease' in value && (value.lease === null || runId.accepts(value.lease)) &&
    'stamp' in value && (value.stamp === null || (typeof value.stamp === 'string' && value.stamp.length > 0));
}

export function validateVolume(key: string, record: unknown): VolumeRecord {
  if (!isRecord(record) || volumeKey(record) !== key) throw mismatch();
  return record;
}

export function verifyVolume(record: VolumeRecord, actual: VolumeIdentity | null): string {
  const { name, marks } = volumeIntent(record);
  if (!actual || actual.id !== name || typeof actual.stamp !== 'string' || !actual.stamp ||
      (record.stamp !== null && record.stamp !== actual.stamp) ||
      !Object.entries(marks).every(([key, value]) => actual.labels?.[key] === value)) throw mismatch();
  return actual.stamp;
}

// Called under the volume lock. Only the first attempt may create a volume.
// A retry must prove that the object matches the identity saved before creation.
export async function acquireVolume(
  journal: LeaseJournal, scope: VolumeScope, run: string, backend: VolumeBackend,
): Promise<VolumeRecord> {
  if (!runId.accepts(run)) throw mismatch();
  const key = volumeKey(scope);
  const previous = await journal.read();
  if (previous) {
    validateVolume(key, previous);
    if (previous.lease && previous.lease !== run) throw new RunError('VOLUME_BUSY', 'Another run holds the volume.');
  }
  let record: VolumeRecord = previous ?? {
    ...scope, version: 1, id: randomUUID(), generation: randomUUID(), stamp: null, lease: null,
  };
  const intent = volumeIntent(record);
  if (!previous) {
    await journal.save(record);
    const created = await backend.create(intent);
    if (created.id !== intent.name || !created.stamp) throw mismatch();
    record = { ...record, stamp: created.stamp };
  }
  const stamp = verifyVolume(record, await backend.inspect(intent.name));
  const attached = { ...record, stamp, lease: run };
  await journal.save(attached);
  return attached;
}

// Only a reconciler that has retired every workload may release its lease.
export async function releaseVolume(journal: LeaseJournal, run: string): Promise<void> {
  const record = await journal.read();
  if (record?.lease === run) await journal.save({ ...record, lease: null });
}
