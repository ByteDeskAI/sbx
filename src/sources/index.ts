import type { Compose, Options } from '../compose/reader.ts';
import type { SourceLocation } from '../errors.ts';
import type { Options as PluginOptions } from '../plugins/provider.ts';
import type { Catalog } from '../providers/registry.ts';

interface Request {
  kind?: string; path?: string | undefined; configFile?: string; reader?: string; location?: SourceLocation;
}

interface Overlay { source: {kind: 'overlay'; path?: string}; workloads: []; storage: [] }
export type Inventory = Compose | Plugin | Overlay;
interface Reader {
  type: string;
  read(root: string, request: Request, options?: Selection): Promise<Inventory>;
}
interface Selection extends Options { plugins?: PluginOptions; readers?: Catalog<Reader> }
import { readCompose } from '../compose/reader.ts';
import { DiscoveryError } from '../errors.ts';
import { type Inventory as Plugin, pluginSourceReader } from '../plugins/reader.ts';
import { createRegistry } from '../providers/registry.ts';

// Extension point 1: a source reader turns repo files into neutral inventory rows. The planner asks
// for a kind and receives `{ source, workloads, storage }`. It never names a file format itself.
export const sourceReaders = createRegistry<Reader>('source reader', ['read']);

sourceReaders.register({
  type: 'compose',
  read: (root, { path }, options) => readCompose(root, path, options),
});

// A self-contained overlay declares every workload itself, so this reader contributes no rows.
sourceReaders.register({
  type: 'overlay',
  read: async (_root, { configFile }) => ({ source: { kind: 'overlay', ...(configFile !== undefined && {path: configFile}) }, workloads: [], storage: [] }),
});

function checkShape(result: Inventory, type: string): Inventory {
  if (!result || result.source?.kind !== type || !Array.isArray(result.workloads) || !Array.isArray(result.storage)) {
    throw new DiscoveryError('SOURCE_RESPONSE', `The ${type} source reader returned an unexpected inventory shape.`);
  }
  return result;
}

export async function readSource(root: string, request: Request = {}, options?: Selection): Promise<Inventory> {
  const type = request.kind ?? 'compose';
  // A reader plug-in is a type the machine installed. The overlay asks for it by name.
  if (type === 'plugin') {
    if (!request.reader) {
      throw new DiscoveryError('SOURCE_READER', 'A plugin source needs a reader.', request.location);
    }
    const reader = await pluginSourceReader(root, {reader: request.reader, location: request.location}, options?.plugins);
    return checkShape(await reader.read(), type);
  }
  const reader = (options?.readers ?? sourceReaders.snapshot()).get(type, request.location);
  return checkShape(await reader.read(root, request, options), type);
}
