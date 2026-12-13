import type { Options } from './provider.ts';
import type { ReaderRow } from './methods.ts';
import type { SourceLocation } from '../errors.ts';

interface Selection { reader: string; location?: SourceLocation | undefined }
interface InventoryRow {
  id: string;
  role: 'long-running';
  location: SourceLocation;
  profile: { anyOf: string[] };
  ports: [];
  dependencies: [];
  storage: [];
  environment: [];
  environmentFiles: [];
  image?: string;
  command?: string[];
}
interface ReaderResult { workloads: ReaderRow[] }
export interface Inventory {
  source: {
    kind: 'plugin'; reader: string; version: string; sha256: string;
    reads: readonly string[]; files: string[];
  };
  workloads: InventoryRow[];
  storage: [];
}
interface Reader { type: string; read(): Promise<Inventory> }
type Files = Record<string, string>;
import { resolve } from 'node:path';
import { DiscoveryError } from '../errors.ts';
import { confinedPath, readText } from '../files.ts';
import { fail } from './errors.ts';
import { selectPlugin } from './provider.ts';

const maxFileBytes = 512 * 1024;

// The core opens each file the manifest asks for: a literal path inside the tree, no links out of
// it, and a size limit. A file that is absent is left out.
async function gather(root: string, reads: readonly string[]): Promise<Files> {
  const files: Files = {};
  for (const name of reads) {
    const location = { file: name, line: 1, column: 1 };
    let path;
    try {
      path = await confinedPath(root, resolve(root, name), 'file', location);
    } catch (error) {
      if (error instanceof DiscoveryError && error.code === 'PATH_NOT_FOUND') continue;
      throw error;
    }
    files[name] = await readText(path, maxFileBytes, location);
  }
  return files;
}

// Turns the reply into the inventory rows every reader returns. The schema already bounded the
// reply. These checks need the request: a row must point into a file the plug-in was sent.
export function inventoryRows(reply: ReaderResult, files: Files, name: string): InventoryRow[] {
  const ids = new Set();
  return reply.workloads.map(({ id, argv, image, location: { file, line, column = 1 } }) => {
    if (ids.has(id) || !Object.hasOwn(files, file)) {
      fail('PLUGIN_RESPONSE', `The plug-in "${name}" sent a duplicate workload or a location outside the files it was sent.`,
        { plugin: name });
    }
    ids.add(id);
    return {
      id, role: 'long-running', location: { file, line, column }, profile: { anyOf: [] }, ports: [], dependencies: [],
      storage: [], environment: [], environmentFiles: [],
      ...(image !== undefined && { image }), ...(argv && { command: argv }),
    };
  });
}

/**
 * The source reader port, filled by an installed reader plug-in. The overlay names the reader. The
 * machine's store supplies it. `plugins.pins` holds the versions a grant approved, when one applies.
 */
export async function pluginSourceReader(root: string, { reader: name, location }: Selection, { roots = [root], ...options }: Options = {}): Promise<Reader> {
  const provider = await selectPlugin('reader', name, { ...options, roots, ...(location && {location}) });
  return {
    type: name,
    async read() {
      const session = await provider.open();
      try {
        const { reads = [] } = session.manifest;
        const files = await gather(root, reads);
        if (!Object.keys(files).length) {
          fail('SOURCE_NOT_FOUND', `The tree holds none of the files the reader "${name}" reads: ${reads.join(', ')}.`,
            location ? { location } : {});
        }
        const reply = await session.read({ files });
        const { version, sha256 } = provider.plugin;
        return {
          source: { kind: 'plugin', reader: name, version, sha256, reads, files: Object.keys(files) },
          workloads: inventoryRows(reply, files, name), storage: [],
        };
      } finally {
        await session.close();
      }
    },
  };
}
