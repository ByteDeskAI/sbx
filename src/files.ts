import type { SourceLocation } from './errors.ts';
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { DiscoveryError } from './errors.ts';

export function isWithin(directory: string, path: string): boolean {
  const rest = relative(directory, path);
  return rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

export async function confinedPath(root: string, candidate: string, type: 'file' | 'directory' | 'file or directory', location?: SourceLocation): Promise<string> {
  function assertWithin(path: string) {
    if (!isWithin(root, path)) {
      throw new DiscoveryError('PATH_OUTSIDE_TREE', 'The path must be inside the selected tree.', location);
    }
  }
  candidate = resolve(candidate);
  assertWithin(candidate);
  try {
    const canonical = await realpath(candidate);
    assertWithin(canonical);
    const info = await stat(canonical);
    if (type === 'file' ? info.isFile() : type === 'directory' ? info.isDirectory() : info.isFile() || info.isDirectory()) {
      return canonical;
    }
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  throw new DiscoveryError('PATH_NOT_FOUND', `Expected an existing ${type} inside the selected tree.`, location);
}

export async function readText(path: string, maxBytes: number, location?: SourceLocation): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new DiscoveryError('INVALID_FILE', 'Expected a regular file.', location);
    if (info.size > maxBytes) throw new DiscoveryError('FILE_LIMIT', 'Input file exceeds the size limit.', location);
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) return bytes.toString('utf8', 0, length);
      length += bytesRead;
    }
    throw new DiscoveryError('FILE_LIMIT', 'Input file exceeds the size limit.', location);
  } finally {
    await file.close();
  }
}
