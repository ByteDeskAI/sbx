import { createRegistry } from '../providers/registry.ts';
import { openRunStore as openLocalRuns } from '../run/store.ts';
import * as grants from '../trust/store.ts';

/**
 * The store port. A store keeps what sbx must remember between commands: run records with their
 * locks and private files, and grants.
 *
 * Rules every store keeps:
 * - Private to one user and outside every checkout. `openRuns` and `openGrants` refuse a location
 *   that another user owns, that others can read, or that is inside one of `roots`.
 * - Atomic writes. A reader sees the last complete record or the new one, also after a crash.
 * - Strict records. `save` and `read` refuse a record that is malformed, oversized or from another
 *   store. A stored grant is refused unless its ID is the digest of its policy.
 * - `lock` excludes every other holder of the same run, in this process or another, and leaves
 *   other runs free. The lock ends when its holder dies.
 * - Two stores are separate. A record or a grant copied from one is refused by the other.
 *
 */
export interface Store {
  type: string;
  openRuns: typeof openLocalRuns;
  openGrants: typeof grants.openStore;
  readGrant: typeof grants.readGrant;
  saveGrant: typeof grants.saveGrant;
  removeGrant: typeof grants.removeGrant;
}
export const stores = createRegistry<Store>('store', ['openRuns', 'openGrants', 'readGrant', 'saveGrant', 'removeGrant']);

// Today's behavior: JSON files in private directories on this machine.
stores.register({
  type: 'local-files', openRuns: openLocalRuns, openGrants: grants.openStore,
  readGrant: grants.readGrant, saveGrant: grants.saveGrant, removeGrant: grants.removeGrant,
});

// The store every command uses. Settings and flags choose its paths, never its type.
const store = (): Readonly<Store> => stores.get('local-files');

export const openRunStore: Store['openRuns'] = (path, options) => store().openRuns(path, options);
export const openGrantStore: Store['openGrants'] = (path, roots) => store().openGrants(path, roots);
export const readGrant: Store['readGrant'] = (handle, family) => store().readGrant(handle, family);
export const saveGrant: Store['saveGrant'] = (handle, policy, grantId) => store().saveGrant(handle, policy, grantId);
export const removeGrant: Store['removeGrant'] = (handle, family) => store().removeGrant(handle, family);
