import type { BigIntStats } from 'node:fs';

interface Entry { readonly path: string; readonly info: BigIntStats }
interface PluginFile { readonly name: string; readonly mode: number; readonly size: number }
export interface PluginTree {
  readonly sha256: string;
  readonly files: readonly PluginFile[];
  readonly directories: readonly string[];
}
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fail } from './errors.ts';

export const treeLimits = Object.freeze({ files: 512, bytes: 16 * 1024 * 1024, depth: 8 });

const stable = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs;
const changed = () => fail('PLUGIN_CHANGED', 'The plug-in directory changed while it was read.');
const invalid = (message: string) => fail('PLUGIN_INVALID', message);

async function fileHash(path: string, info: BigIntStats): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!stable(info, await file.stat({ bigint: true }))) changed();
    return createHash('sha256').update(await file.readFile()).digest('hex');
  } finally {
    await file.close();
  }
}

// One SHA-256 over the whole directory: every directory name, then every file's path, mode and
// bytes, in sorted order. It mirrors the launcher package hash in src/trust/package.js, but takes
// regular files only. A link or a special file is refused, never followed.
export async function hashTree(root: string): Promise<PluginTree> {
  const files: Entry[] = [];
  const directories: Entry[] = [];
  let bytes = 0;
  async function scan(path: string, depth: number): Promise<void> {
    const info = await lstat(path, { bigint: true });
    if (info.isDirectory()) {
      if (depth > treeLimits.depth) invalid('The plug-in directory is nested too deeply.');
      directories.push({ path, info });
      for (const name of (await readdir(path)).sort()) await scan(join(path, name), depth + 1);
    } else if (info.isFile()) {
      bytes += Number(info.size);
      files.push({ path, info });
      if (files.length > treeLimits.files || bytes > treeLimits.bytes) {
        invalid(`A plug-in holds at most ${treeLimits.files} files and ${treeLimits.bytes} bytes.`);
      }
    } else {
      invalid(`A plug-in holds regular files only. "${relative(root, path)}" is a link or a special file.`);
    }
  }
  try {
    if (!(await lstat(root)).isDirectory()) invalid('A plug-in is a directory.');
    await scan(root, 0);
    const hash = createHash('sha256');
    const names = directories.map(({ path }) => relative(root, path)).sort();
    hash.update(JSON.stringify(names) + '\n');
    const rows = [];
    for (const { path, info } of files) {
      const row = { name: relative(root, path), mode: Number(info.mode & 0o777n), size: Number(info.size) };
      hash.update(JSON.stringify([row.name, 'file', row.mode, await fileHash(path, info)]) + '\n');
      rows.push(row);
    }
    for (const { path, info } of [...directories, ...files]) {
      if (!stable(info, await lstat(path, { bigint: true }))) changed();
    }
    return { sha256: hash.digest('hex'), files: rows, directories: names.filter(Boolean) };
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string' && ['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP', 'EPERM'].includes(error.code)) changed();
    throw error;
  }
}

// Copies a hashed tree into a new private directory. The caller hashes the copy and compares,
// which also catches a file swapped between the hash and the copy.
export async function copyTree(root: string, { files, directories }: PluginTree, target: string): Promise<void> {
  await mkdir(target, { mode: 0o700 });
  for (const name of directories) await mkdir(join(target, name), { mode: 0o700 });
  for (const { name, mode } of files) {
    await copyFile(join(root, name), join(target, name), constants.COPYFILE_EXCL);
    await chmod(join(target, name), mode);
  }
}
