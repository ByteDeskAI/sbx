import type { Checkout, Identity } from './identity.ts';
import { kinds, type Grant, type Policy } from './contracts.ts';
import { Ajv } from 'ajv';
import { randomUUID } from 'node:crypto';
import { lstat, open, rename, rm, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readText } from '../files.ts';
import { deny, digest, operatorId, outsideCheckouts, ownedDirectory, sameIdentity } from './identity.ts';

export async function openStore(path: string, roots: readonly string[]): Promise<Identity> {
  const store = await ownedDirectory(path, 'TRUST_STORE');
  outsideCheckouts(resolve(path), roots, 'TRUST_STORE');
  outsideCheckouts(store.path, roots, 'TRUST_STORE');
  const info = await lstat(store.path);
  if ((info.mode & 0o777) !== 0o700) deny('TRUST_STORE', 'The grant directory must have mode 0700.');
  return store;
}

function grantPath(store: Identity, family: Checkout): string {
  return join(store.path, `${digest(family)}.json`);
}

function invalidGrant(): never {
  deny('TRUST_POLICY', 'The machine grant is invalid or uses an unsupported version.');
}

// Older grants may omit provider pins. The live checkout, store and launcher are also checked
// against the original identities before the caller consumes their fields.
const path = {type: 'string', pattern: '^/'};
const identity = {
  type: 'object', required: ['path', 'device', 'inode', 'owner'],
  properties: {path, device: {type: 'string'}, inode: {type: 'string'}, owner: {type: 'integer'}},
};
const text = { type: 'string' };
const provider = {
  type: 'object', required: ['type', 'version'], properties: {
    type: text, version: {type: ['string', 'null']},
    executables: {type: 'object', additionalProperties: {
      type: 'object', required: ['path', 'sha256'], properties: {path, sha256: text},
    }},
  },
};
const capability = {
  type: 'object', required: ['kind', 'id', 'scope'], properties: {
    kind: {enum: kinds}, id: {type: ['string', 'null']}, scope: {type: 'object'}, detail: text,
  },
};
const validate = new Ajv({ownProperties: true}).compile<Grant>({
  type: 'object', required: ['policy', 'grantId'], properties: {
    grantId: text, policy: {
      type: 'object', required: ['version', 'family', 'launcher', 'linkedRoots', 'executableDirs', 'capabilities', 'store'],
      properties: {
        version: {const: 1}, family: {type: 'object'}, launcher: {type: 'object', required: ['path'], properties: {path}},
        linkedRoots: {type: 'array', items: identity}, executableDirs: {type: 'array', items: path},
        capabilities: {type: 'array', items: capability}, store: identity,
        providers: {type: 'object', additionalProperties: provider},
      },
    },
  },
});

export async function readGrant(store: Identity, family: Checkout): Promise<Grant> {
  const path = grantPath(store, family);
  let raw;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.uid !== operatorId() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600) invalidGrant();
    raw = await readText(path, 1024 * 1024);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') throw error;
    if (error.code === 'ENOENT') deny('TRUST_NOT_ENROLLED', 'No machine grant covers this checkout family.');
    if (['ELOOP', 'FILE_LIMIT', 'INVALID_FILE'].includes(error.code)) invalidGrant();
    throw error;
  }
  let grant: unknown;
  try {
    grant = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) invalidGrant();
    throw error;
  }
  if (!validate(grant)) invalidGrant();
  const { policy } = grant;
  if (!sameIdentity(policy.family, family) || grant.grantId !== digest(policy)) invalidGrant();
  if (!sameIdentity(store, policy.store)) deny('TRUST_STORE', 'The grant belongs to a different grant store.');
  return grant;
}

export async function saveGrant(store: Identity, policy: Policy, grantId: string): Promise<void> {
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

export async function removeGrant(store: Identity, family: Checkout): Promise<string> {
  const { grantId } = await readGrant(store, family);
  try {
    await unlink(grantPath(store, family));
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') throw error;
    if (error.code === 'ENOENT') deny('TRUST_NOT_ENROLLED', 'No machine grant covers this checkout family.');
    throw error;
  }
  return grantId;
}
