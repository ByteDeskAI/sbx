import type { BigIntStats } from 'node:fs';
import type { Tree } from '../tree.ts';
import type { SourceLocation } from '../errors.ts';

export interface Identity { path: string; device: string; inode: string; owner: number }
export interface Executable extends Identity { sha256: string }
export type Checkout = {kind: 'directory'; root: Identity} | {kind: 'git'; root: Identity; common: Identity};
type CheckPath = (path: string) => void;
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, open, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { DiscoveryError } from '../errors.ts';
import { isWithin } from '../files.ts';

export function deny(code: string, message: string, location?: SourceLocation): never {
  throw new DiscoveryError(code, message, location);
}

export function digest<T>(value: T): string {
  const data = JSON.stringify(value, (_key: string, item: unknown): unknown => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    const fields: [string, unknown][] = Object.entries(item);
    return Object.fromEntries(fields.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return createHash('sha256').update(data ?? 'undefined').digest('hex');
}

function identity(path: string, info: BigIntStats): Identity {
  return { path, device: String(info.dev), inode: String(info.ino), owner: Number(info.uid) };
}

export const sameIdentity = <A, B>(a: A, b: B): boolean => digest(a) === digest(b);

export function operatorId(): number {
  if (!process.getuid) deny('TRUST_PLATFORM', 'The trust store requires POSIX ownership and permissions.');
  return process.getuid();
}

export async function ownedDirectory(path: string, code: string): Promise<Identity> {
  if (typeof path !== 'string' || !isAbsolute(path)) deny(code, 'An absolute directory path is required.');
  try {
    const canonical = await realpath(path);
    const info = await stat(canonical, { bigint: true });
    if (info.isDirectory() && Number(info.uid) === operatorId()) return identity(canonical, info);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string' || !['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error.code)) throw error;
  }
  deny(code, 'The selected directory must exist and belong to the operator.');
}

export async function resolveExecutableDirectory(path: string): Promise<string> {
  if (typeof path === 'string' && isAbsolute(path)) {
    try {
      const canonical = await realpath(path);
      if ((await stat(canonical)).isDirectory()) return canonical;
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string' || !['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error.code)) throw error;
    }
  }
  deny('TRUST_EXECUTABLE', 'An executable directory must be an existing absolute path.');
}

export async function identifyCheckout(tree: Tree): Promise<Checkout> {
  const root = await ownedDirectory(tree.root, 'TRUST_CHECKOUT');
  if (root.path !== tree.root) deny('TRUST_CHECKOUT', 'The checkout root changed.');
  if (tree.kind === 'directory') return { kind: 'directory', root };
  const { commonDir, gitDir, linked } = tree.git;
  const common = await ownedDirectory(commonDir, 'TRUST_CHECKOUT');
  const primaryPath = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
  const primary = await ownedDirectory(primaryPath, 'TRUST_CHECKOUT');
  if (common.path !== commonDir || primary.path !== primaryPath) {
    deny('TRUST_CHECKOUT', 'The Git common directory changed.');
  }
  if (linked) {
    for (const path of [dirname(gitDir), gitDir]) {
      const directory = await ownedDirectory(path, 'TRUST_CHECKOUT');
      if (directory.path !== path) deny('TRUST_CHECKOUT', 'The linked-worktree registration changed.');
    }
    for (const path of [join(tree.root, '.git'), join(gitDir, 'gitdir'), join(gitDir, 'commondir')]) {
      const info = await lstat(path);
      if (!info.isFile() || info.uid !== operatorId()) {
        deny('TRUST_CHECKOUT', 'The operator must own the linked-worktree registration files.');
      }
    }
  }
  return { kind: 'git', root: primary, common };
}

export async function verifyLocation(tree: Tree, linkedRoots: readonly Identity[]): Promise<void> {
  if (tree.kind !== 'git' || !tree.git.linked) return;
  for (const region of linkedRoots) {
    if (!isWithin(region.path, tree.root)) continue;
    const live = await ownedDirectory(region.path, 'TRUST_WORKTREE_LOCATION');
    if (sameIdentity(region, live)) return;
  }
  deny('TRUST_WORKTREE_LOCATION', 'This linked worktree is outside the approved worktree roots.', {
    file: '.git', line: 1, column: 1,
  });
}

export function outsideCheckouts(path: string, roots: readonly string[], code: string): void {
  if (roots.some((root) => isWithin(root, path))) {
    deny(code, 'Use an operator-controlled path outside the enrolled checkout roots.');
  }
}

export async function executableIdentity(candidate: string, code: string, allowedPath: CheckPath, location?: SourceLocation): Promise<Executable> {
  try {
    const path = await realpath(candidate);
    allowedPath(path);
    await access(path, constants.X_OK);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (before.isFile()) {
        const hash = createHash('sha256');
        for await (const chunk of file.createReadStream({ autoClose: false })) {
          if (!Buffer.isBuffer(chunk)) throw new TypeError('Expected file bytes.');
          hash.update(chunk);
        }
        const after = await file.stat({ bigint: true });
        const current = await stat(path, { bigint: true });
        if (await realpath(candidate) === path && before.ctimeNs === after.ctimeNs &&
            after.ctimeNs === current.ctimeNs && sameIdentity(identity(path, before), identity(path, current))) {
          return { ...identity(path, before), sha256: hash.digest('hex') };
        }
      }
    } finally {
      await file.close();
    }
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string' || !['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP', 'EPERM'].includes(error.code)) throw error;
  }
  deny(code, 'The executable is unavailable or changed during verification.', location);
}

export async function resolveExecutable(command: string, directories: readonly string[], roots: readonly string[], location?: SourceLocation): Promise<Executable> {
  const absolute = isAbsolute(command);
  if ((!absolute && basename(command) !== command) || command === '.' || command === '..') {
    deny('TRUST_EXECUTABLE', 'Use a pinned host executable and pass checkout scripts as arguments.', location);
  }
  for (const directory of directories) {
    const candidate = absolute ? command : join(directory, command);
    if (!isWithin(directory, candidate)) continue;
    try {
      await access(candidate, constants.X_OK);
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error)) throw error;
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
      if (error.code === 'EACCES') break;
      throw error;
    }
    return executableIdentity(candidate, 'TRUST_EXECUTABLE', (path) => {
      outsideCheckouts(path, roots, 'TRUST_EXECUTABLE');
      if (!directories.some((dir) => isWithin(dir, path))) {
        deny('TRUST_EXECUTABLE', 'The resolved executable is outside the approved executable directories.', location);
      }
    }, location);
  }
  deny('TRUST_EXECUTABLE', 'The host executable was not found in the approved executable directories.', location);
}
