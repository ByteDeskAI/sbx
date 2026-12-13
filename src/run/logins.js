import { openRunStore } from '../store/index.js';
import { RunError } from './errors.ts';
import { runVersion, scopedTree, selectRun } from './store.js';

export async function readRunLogins({ store: path, tree: input, id }) {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: [tree] });
  const record = await selectRun(store, tree, id);
  const unavailable = () => new RunError('RUN_LOGINS_UNAVAILABLE', 'This run has no available test logins.');
  if (['stopped', 'stopping', 'failed'].includes(record.status)) throw unavailable();
  try {
    return { version: runVersion, id: record.id, identities: await store.readIdentities(record.id) };
  } catch (error) {
    if (error.code === 'ENOENT') throw unavailable();
    throw error;
  }
}
