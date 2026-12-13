import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readlink } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { isWithin } from '../files.js';
import { deny } from './identity.js';

const contents = ['README.md', 'LICENSE', 'NOTICE.md', 'package.json', 'capabilities.json', 'bin', 'src', 'schema', 'node_modules'];
const stable = (a, b) => a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs;
const changed = () => deny('TRUST_LAUNCHER', 'The launcher package is incomplete or changed during verification.');

async function fileHash(path, info) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || !stable(info, before)) changed();
    const hash = createHash('sha256');
    if (before.size <= 1024n * 1024n) hash.update(await file.readFile());
    else for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest('hex');
  } finally {
    await file.close();
  }
}

export async function packageHash(root) {
  const hash = createHash('sha256');
  const files = [];
  const directories = [];
  async function scan(path) {
    const info = await lstat(path, { bigint: true });
    if (!info.isDirectory()) {
      files.push(path);
      return;
    }
    directories.push({ path, info });
    const entries = await readdir(path, { withFileTypes: true });
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await scan(child);
      else files.push(child);
    }
  }

  async function fingerprint(path) {
    const name = relative(root, path);
    const info = await lstat(path, { bigint: true });
    let row;
    if (info.isFile()) {
      row = [name, 'file', Number(info.mode & 0o777n), await fileHash(path, info)];
    } else if (info.isSymbolicLink() && name.startsWith('node_modules/')) {
      // npm can create nested executable links. Do not read through them.
      const target = await readlink(path);
      if (!isWithin(root, resolve(dirname(path), target))) changed();
      row = [name, 'link', target];
    } else {
      changed();
    }
    return { path, info, row };
  }
  try {
    for (const name of contents) await scan(join(root, name));
    hash.update(JSON.stringify(directories.map(({ path }) => relative(root, path)).sort()) + '\n');
    files.sort();
    const snapshots = [...directories];
    for (let offset = 0; offset < files.length; offset += 32) {
      const batch = await Promise.all(files.slice(offset, offset + 32).map(fingerprint));
      for (const { path, info, row } of batch) {
        hash.update(JSON.stringify(row) + '\n');
        snapshots.push({ path, info });
      }
    }
    for (let offset = 0; offset < snapshots.length; offset += 32) {
      await Promise.all(snapshots.slice(offset, offset + 32).map(async ({ path, info }) => {
        if (!stable(info, await lstat(path, { bigint: true }))) changed();
      }));
    }
    return hash.digest('hex');
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP', 'EPERM'].includes(error.code)) changed();
    throw error;
  }
}
