import { createRegistry } from '../providers/registry.ts';
import { openRunStore as openLocalRuns } from '../run/store.js';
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
 * @typedef {object} RunStore
 * @property {string} [id] The store's own opaque ID. Absent until the store is initialized.
 * @property {() => Promise<string[]>} ids
 * @property {(id: string) => Promise<object>} read `RUN_NOT_FOUND` or `RUN_RECORD_INVALID` when it cannot.
 * @property {(run: object) => Promise<void>} save
 * @property {(id: string, effect: () => any, create?: boolean) => Promise<any>} lock `RUN_BUSY` when held.
 * @property {(id: string) => string} logPath
 * @property {(id: string) => string} eventsPath
 * @property {(id: string) => string} workPath
 * @property {(id: string, identities: object) => Promise<void>} saveIdentities The test logins of one run.
 * @property {(id: string) => Promise<object>} readIdentities
 * @property {(id: string) => Promise<void>} removeIdentities
 * @property {(id: string) => Promise<void>} requestStop
 * @property {(id: string) => Promise<boolean>} stopRequested
 *
 * @typedef {object} GrantStore Plain data that says which store this is. A grant's policy pins it.
 * @property {string} path
 *
 * @typedef {object} Store
 * @property {string} type Such as 'local-files'.
 * @property {(path: string, options?: {initialize?: boolean, create?: boolean, roots?: string[]}) => Promise<RunStore>} openRuns
 * @property {(path: string, roots: string[]) => Promise<GrantStore>} openGrants
 * @property {(store: GrantStore, family: object) => Promise<{grantId: string, policy: object}>} readGrant
 *   `TRUST_NOT_ENROLLED` when there is none, `TRUST_POLICY` when it is invalid.
 * @property {(store: GrantStore, policy: object, grantId: string) => Promise<void>} saveGrant
 * @property {(store: GrantStore, family: object) => Promise<string>} removeGrant Returns the removed grant's ID.
 */
export const stores = createRegistry('store', ['openRuns', 'openGrants', 'readGrant', 'saveGrant', 'removeGrant']);

// Today's behavior: JSON files in private directories on this machine.
stores.register({
  type: 'local-files', openRuns: openLocalRuns, openGrants: grants.openStore,
  readGrant: grants.readGrant, saveGrant: grants.saveGrant, removeGrant: grants.removeGrant,
});

// The store every command uses. Settings and flags choose its paths, never its type.
const store = () => stores.get('local-files');

export const openRunStore = (path, options) => store().openRuns(path, options);
/** @type {typeof grants.openStore} */
export const openGrantStore = (path, roots) => store().openGrants(path, roots);
/** @type {typeof grants.readGrant} */
export const readGrant = (handle, family) => store().readGrant(handle, family);
/** @type {typeof grants.saveGrant} */
export const saveGrant = (handle, policy, grantId) => store().saveGrant(handle, policy, grantId);
/** @type {typeof grants.removeGrant} */
export const removeGrant = (handle, family) => store().removeGrant(handle, family);
