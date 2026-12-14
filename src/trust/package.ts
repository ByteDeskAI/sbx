import type { BigIntStats } from 'node:fs';
interface Snapshot { path: string; info: BigIntStats }
interface Fingerprint extends Snapshot { row: [string, 'file', number, string] | [string, 'link', string] }
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readlink } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { isWithin } from '../files.ts';
import { deny } from './identity.ts';

const contents = ['README.md', 'LICENSE', 'NOTICE.md', 'package.json', 'capabilities.json', 'bin', 'src', 'schema', 'node_modules'];
const stable = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs;
function changed(): never { return deny('TRUST_LAUNCHER', 'The launcher package is incomplete or changed during verification.'); }

async function fileHash(path: string, info: BigIntStats): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || !stable(info, before)) changed();
    const hash = createHash('sha256');
    if (before.size <= 1024n * 1024n) hash.update(await file.readFile());
    else for await (const chunk of file.createReadStream({ autoClose: false })) {
      if (!Buffer.isBuffer(chunk)) throw new TypeError('Expected file bytes.');
      hash.update(chunk);
    }
    return hash.digest('hex');
  } finally {
    await file.close();
  }
}

export async function packageHash(root: string): Promise<string> {
  const hash = createHash('sha256');
  const files: string[] = [];
  const directories: Snapshot[] = [];
  async function scan(path: string): Promise<void> {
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

  async function fingerprint(path: string): Promise<Fingerprint> {
    const name = relative(root, path);
    const info = await lstat(path, { bigint: true });
    let row: Fingerprint['row'];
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
    if (error instanceof Error && 'code' in error && typeof error.code === 'string' && ['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP', 'EPERM'].includes(error.code)) changed();
    throw error;
  }
}
