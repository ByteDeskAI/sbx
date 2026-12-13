import type { Files } from './contracts.ts';
type Visit = (text: string, path: string) => Promise<string[]>;
import { readdir, realpath, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { DiscoveryError } from '../errors.ts';
import { isWithin, readText } from '../files.ts';

const maxSources = 256;

/** Refuses a construct that would let evaluation leave the tree or read the machine. */
export function refuse(message: string, root: string, path: string, text = '', index?: number): never {
  const line = index === undefined ? 1 : text.slice(0, index).split('\n').length;
  throw new DiscoveryError('FRONTEND_ESCAPE', message, { file: relative(root, path), line, column: 1 });
}

// Evaluators follow links. A file or directory they may read must be its own real path inside the
// tree, so no link on the way can point a read elsewhere.
export async function insideTree(root: string, path: string, type: 'file' | 'directory', from: string, text: string, index: number): Promise<string> {
  let real;
  let info;
  try {
    real = await realpath(path);
    info = await stat(real);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string' || !['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error;
  }
  if (!(type === 'file' ? info?.isFile() : info?.isDirectory())) {
    refuse(`An import must name an existing ${type} inside the tree.`, root, from, text, index);
  }
  if (real !== path || !isWithin(root, real)) {
    refuse('An import must stay inside the tree and must not pass through a link.', root, from, text, index);
  }
  return real;
}

/** The regular files with one extension in a directory. A link among them is refused. */
export async function sourcesIn(root: string, directory: string, extension: string, from: string, text: string, index: number): Promise<string[]> {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.name.endsWith(extension) || entry.isDirectory()) continue;
    if (!entry.isFile()) refuse('A package holds a link.', root, from, text, index);
    found.push(join(directory, entry.name));
  }
  return found.sort();
}

/**
 * Reads the entry file and every source it names, once each. `visit(text, path)` checks one source
 * and returns the absolute paths of the sources it imports.
 */
export async function walkSources({ root, file, maxBytes }: Files, visit: Visit): Promise<void> {
  const sources = new Set([file]);
  for (const path of sources) {
    const location = { file: relative(root, path), line: 1, column: 1 };
    if (sources.size > maxSources) {
      throw new DiscoveryError('FILE_LIMIT', `A configuration may read at most ${maxSources} source files.`, location);
    }
    const text = await readText(path, maxBytes, location);
    for (const next of await visit(text, path)) sources.add(next);
  }
}
