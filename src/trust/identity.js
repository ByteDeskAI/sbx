import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, open, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { DiscoveryError } from '../errors.ts';
import { isWithin } from '../files.js';

export function deny(code, message, location) {
  throw new DiscoveryError(code, message, location);
}

export function digest(value) {
  const data = JSON.stringify(value, (_key, item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return createHash('sha256').update(data ?? 'undefined').digest('hex');
}

function identity(path, info) {
  return { path, device: String(info.dev), inode: String(info.ino), owner: Number(info.uid) };
}

export const sameIdentity = (a, b) => digest(a) === digest(b);

export function operatorId() {
  if (!process.getuid) deny('TRUST_PLATFORM', 'The trust store requires POSIX ownership and permissions.');
  return process.getuid();
}

export async function ownedDirectory(path, code) {
  if (typeof path !== 'string' || !isAbsolute(path)) deny(code, 'An absolute directory path is required.');
  try {
    const canonical = await realpath(path);
    const info = await stat(canonical, { bigint: true });
    if (info.isDirectory() && Number(info.uid) === operatorId()) return identity(canonical, info);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error.code)) throw error;
  }
  deny(code, 'The selected directory must exist and belong to the operator.');
}

export async function resolveExecutableDirectory(path) {
  if (typeof path === 'string' && isAbsolute(path)) {
    try {
      const canonical = await realpath(path);
      if ((await stat(canonical)).isDirectory()) return canonical;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error.code)) throw error;
    }
  }
  deny('TRUST_EXECUTABLE', 'An executable directory must be an existing absolute path.');
}

export async function identifyCheckout(tree) {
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

export async function verifyLocation(tree, linkedRoots) {
  if (!tree.git?.linked) return;
  for (const region of linkedRoots) {
    if (!isWithin(region.path, tree.root)) continue;
    const live = await ownedDirectory(region.path, 'TRUST_WORKTREE_LOCATION');
    if (sameIdentity(region, live)) return;
  }
  deny('TRUST_WORKTREE_LOCATION', 'This linked worktree is outside the approved worktree roots.', {
    file: '.git', line: 1, column: 1,
  });
}

export function outsideCheckouts(path, roots, code) {
  if (roots.some((root) => isWithin(root, path))) {
    deny(code, 'Use an operator-controlled path outside the enrolled checkout roots.');
  }
}

export async function executableIdentity(candidate, code, allowedPath, location) {
  try {
    const path = await realpath(candidate);
    allowedPath(path);
    await access(path, constants.X_OK);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (before.isFile()) {
        const hash = createHash('sha256');
        for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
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
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP', 'EPERM'].includes(error.code)) throw error;
  }
  deny(code, 'The executable is unavailable or changed during verification.', location);
}

export async function resolveExecutable(command, directories, roots, location) {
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
