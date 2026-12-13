import { runId, identityDecoder, type RunId, type Identity } from '../domain/identity.ts';
import { openRunStore } from '../store/index.js';
import { runVersion, scopedTree } from './store.js';
import { RunError } from './errors.ts';

export type RunStatus = 'starting' | 'ready' | 'degraded' | 'unknown' | 'stopping' | 'stopped' | 'failed';
interface Snapshot {
  readonly id: RunId;
  readonly generation: Identity<'generation'>;
  readonly revision?: string | null | undefined;
  readonly tree: string;
  readonly status: RunStatus;
  readonly createdAt: number;
  readonly expiresAt: number | null;
}

interface RunRecord extends Snapshot {
  readonly summary?: object;
}

export interface PublicRun extends Snapshot {
  readonly reason?: string;
  readonly listeners?: unknown;
  readonly endpoints?: unknown;
}

export interface RunListing {
  readonly version: number;
  readonly runs: readonly PublicRun[];
  readonly pending: readonly RunId[];
}

export interface QueryOptions {
  readonly store: string;
  readonly tree?: string;
  readonly clock?: () => number;
  readonly all?: boolean;
}

export type RunQuery = (options: QueryOptions) => Promise<RunListing>;
const generationId = identityDecoder<'generation'>();
const states: ReadonlySet<string> = new Set(['starting', 'ready', 'degraded', 'unknown', 'stopping', 'stopped', 'failed']);

function validRecord(value: unknown): value is RunRecord {
  return typeof value === 'object' && value !== null &&
    'id' in value && runId.accepts(value.id) && 'generation' in value && generationId.accepts(value.generation) &&
    'tree' in value && typeof value.tree === 'string' &&
    'status' in value && typeof value.status === 'string' && states.has(value.status) &&
    'createdAt' in value && typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) &&
    'expiresAt' in value && (value.expiresAt === null || (typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt))) &&
    (!('revision' in value) || value.revision === null || typeof value.revision === 'string') &&
    (!('summary' in value) || (typeof value.summary === 'object' && value.summary !== null && !Array.isArray(value.summary)));
}

function fresh(summary: object | undefined, now: number): boolean {
  if (!summary || !('evidence' in summary)) return false;
  const evidence = summary.evidence;
  return typeof evidence === 'object' && evidence !== null && 'validUntil' in evidence &&
    typeof evidence.validUntil === 'number' && Number.isFinite(evidence.validUntil) && evidence.validUntil > now;
}

export function publicRun(record: RunRecord, now: number): PublicRun {
  const { id, generation, revision, status, tree, createdAt, expiresAt, summary } = record;
  const result = { id, generation, revision, tree, createdAt, expiresAt, ...summary, status };
  Object.assign(result, { id, tree, generation, revision, createdAt, expiresAt });
  if ((status === 'ready' || status === 'degraded') &&
      (!fresh(summary, now) || (expiresAt !== null && now >= expiresAt))) {
    return { ...result, status: 'unknown', reason: 'EVIDENCE_STALE' };
  }
  return result;
}

interface JournalReader {
  ids(): Promise<readonly string[]>;
  read(id: string): Promise<unknown>;
}

function reader(value: unknown): value is JournalReader {
  return typeof value === 'object' && value !== null && 'ids' in value && typeof value.ids === 'function' &&
    'read' in value && typeof value.read === 'function';
}

export const listRuns: RunQuery = async ({ store: path, tree: input, clock = Date.now, all = false }) => {
  const tree = await scopedTree(input);
  const store: unknown = await openRunStore(path, { roots: all ? [] : [tree] });
  if (!reader(store)) throw new RunError('RUN_STORE_INVALID', 'The run store is unavailable.');
  const runs: PublicRun[] = [];
  for (const id of await store.ids()) {
    const record = await store.read(id);
    if (!validRecord(record) || record.id !== id) throw new RunError('RUN_RECORD_INVALID', 'Invalid run record.');
    if (all || record.tree === tree) runs.push(publicRun(record, clock()));
  }
  runs.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  return { version: runVersion, runs, pending: runs.filter(({ status }) => status === 'stopping').map(({ id }) => id) };
};
