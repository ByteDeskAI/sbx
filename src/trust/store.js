import { randomUUID } from 'node:crypto';
import { lstat, open, rename, rm, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readText } from '../files.ts';
import { deny, digest, operatorId, outsideCheckouts, ownedDirectory, sameIdentity } from './identity.js';

export async function openStore(path, roots) {
  const store = await ownedDirectory(path, 'TRUST_STORE');
  outsideCheckouts(resolve(path), roots, 'TRUST_STORE');
  outsideCheckouts(store.path, roots, 'TRUST_STORE');
  const info = await lstat(store.path);
  if ((info.mode & 0o777) !== 0o700) deny('TRUST_STORE', 'The grant directory must have mode 0700.');
  return store;
}

function grantPath(store, family) {
  return join(store.path, `${digest(family)}.json`);
}

const invalidGrant = () => deny('TRUST_POLICY', 'The machine grant is invalid or uses an unsupported version.');
const providersValid = (providers) => providers === undefined || (providers !== null && typeof providers === 'object' &&
  Object.values(providers).every((entry) => typeof entry?.type === 'string' &&
    (entry.version === null || typeof entry.version === 'string')));
const pathsValid = (xs) => Array.isArray(xs) && xs.every((x) => typeof x === 'string' && x.startsWith('/'));

export async function readGrant(store, family) {
  const path = grantPath(store, family);
  let raw;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.uid !== operatorId() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600) invalidGrant();
    raw = await readText(path, 1024 * 1024);
  } catch (error) {
    if (error.code === 'ENOENT') deny('TRUST_NOT_ENROLLED', 'No machine grant covers this checkout family.');
    if (['ELOOP', 'FILE_LIMIT', 'INVALID_FILE'].includes(error.code)) invalidGrant();
    throw error;
  }
  let grant;
  try {
    grant = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) invalidGrant();
    throw error;
  }
  const policy = grant?.policy;
  if (policy?.version !== 1 || digest(policy.family) !== digest(family) || !policy.launcher ||
      !Array.isArray(policy.linkedRoots) || !pathsValid(policy.linkedRoots.map((root) => root?.path)) ||
      !pathsValid(policy.executableDirs) || !Array.isArray(policy.capabilities) ||
      policy.capabilities.some((row) => !row?.kind || !row.scope) || !providersValid(policy.providers) ||
      grant.grantId !== digest(policy)) invalidGrant();
  if (!sameIdentity(store, policy.store)) deny('TRUST_STORE', 'The grant belongs to a different grant store.');
  return grant;
}

export async function saveGrant(store, policy, grantId) {
  const path = grantPath(store, policy.family);
  const pending = join(store.path, `.pending-${randomUUID()}`);
  const data = JSON.stringify({ grantId, policy }, null, 2);
  if (Buffer.byteLength(data) > 1024 * 1024) invalidGrant();
  const file = await open(pending, 'wx', 0o600);
  try {
    try {
      await file.chmod(0o600);
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(pending, path);
  } finally {
    await rm(pending, { force: true });
  }
}

export async function removeGrant(store, family) {
  const { grantId } = await readGrant(store, family);
  try {
    await unlink(grantPath(store, family));
  } catch (error) {
    if (error.code === 'ENOENT') deny('TRUST_NOT_ENROLLED', 'No machine grant covers this checkout family.');
    throw error;
  }
  return grantId;
}
