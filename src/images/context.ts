import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { defaultLimits, scanTree } from '../detect/scan.ts';
import { DiscoveryError } from '../errors.ts';

export const contextLimits = Object.freeze({ files: 4096, fileBytes: 16 * 1024 * 1024, bytes: 128 * 1024 * 1024 });

interface Limits { files: number; fileBytes: number; bytes: number }
interface Scan { hit: { message: string; file?: string }[]; files: string[] }
export interface Snapshot { sha256: string; files: number; bytes: number }

function fail(code: string, message: string, file?: string): never {
  throw new DiscoveryError(code, message, file ? { file, line: 1, column: 1 } : undefined);
}

function isScan(value: unknown): value is Scan {
  return value !== null && typeof value === 'object' &&
    'files' in value && Array.isArray(value.files) && value.files.every((path: unknown) => typeof path === 'string') &&
    'hit' in value && Array.isArray(value.hit) && value.hit.every((entry: unknown) =>
      entry !== null && typeof entry === 'object' && 'message' in entry && typeof entry.message === 'string' &&
      (!('file' in entry) || typeof entry.file === 'string'));
}

/**
 * The build context of a tree: the files detection may read, so no secret, nothing `.gitignore`
 * hides, no link and no dependency or output folder. Returns one SHA-256 over every path, its
 * executable bit and its bytes. With `target`, a new private directory, it also writes the copy
 * that an image source is handed. A tree past the limits is refused, never cut short.
 */
export async function snapshotContext(root: string, target?: string, limits: Limits = contextLimits): Promise<Snapshot> {
  const scan: unknown = await scanTree(root, { ...defaultLimits, maxMilliseconds: 30_000 });
  if (!isScan(scan)) fail('IMAGE_CONTEXT_CHANGED', 'The build context could not be verified.');
  const [hit] = scan.hit;
  if (hit) fail('IMAGE_CONTEXT_LIMIT', `The build context could not be read whole. ${hit.message}`, hit.file);
  if (scan.files.length > limits.files) fail('IMAGE_CONTEXT_LIMIT', `A build context holds at most ${limits.files} files.`);
  const hash = createHash('sha256');
  let bytes = 0;
  for (const path of scan.files) {
    let file;
    try {
      file = await open(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string' ||
          !['ENOENT', 'ELOOP', 'EACCES', 'EPERM', 'ENOTDIR', 'ENXIO'].includes(error.code)) throw error;
      fail('IMAGE_CONTEXT_CHANGED', 'A file of the build context changed while it was read.', path);
    }
    try {
      const info = await file.stat();
      if (!info.isFile()) fail('IMAGE_CONTEXT_CHANGED', 'A file of the build context changed while it was read.', path);
      if (info.size > limits.fileBytes || (bytes += info.size) > limits.bytes) {
        fail('IMAGE_CONTEXT_LIMIT', `A build context holds at most ${limits.fileBytes} bytes in one file and ${limits.bytes} in all.`,
          path);
      }
      const data = await file.readFile();
      if (data.length !== info.size) fail('IMAGE_CONTEXT_CHANGED', 'A file of the build context changed while it was read.', path);
      const mode = info.mode & 0o111 ? 0o755 : 0o644;
      hash.update(JSON.stringify([path, mode, createHash('sha256').update(data).digest('hex')]) + '\n');
      if (target) {
        await mkdir(dirname(join(target, path)), { recursive: true, mode: 0o700 });
        await writeFile(join(target, path), data, { mode, flag: 'wx' });
      }
    } finally {
      await file.close();
    }
  }
  return { sha256: hash.digest('hex'), files: scan.files.length, bytes };
}
