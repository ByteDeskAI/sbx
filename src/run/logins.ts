import type { Logins } from './journal.ts';
interface LoginRequest { store: string; tree?: string; id?: string }
interface LoginResult { version: 1; id: string; identities: Logins }
import { openRunStore } from '../store/index.ts';
import { RunError } from './errors.ts';
import { runVersion, scopedTree, selectRun } from './store.ts';

export async function readRunLogins({ store: path, tree: input, id }: LoginRequest): Promise<LoginResult> {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: [tree] });
  const record = await selectRun(store, tree, id);
  const unavailable = () => new RunError('RUN_LOGINS_UNAVAILABLE', 'This run has no available test logins.');
  if (['stopped', 'stopping', 'failed'].includes(record.status)) throw unavailable();
  try {
    return { version: runVersion, id: record.id, identities: await store.readIdentities(record.id) };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw unavailable();
    throw error;
  }
}
