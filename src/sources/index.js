import { readCompose } from '../compose/reader.js';
import { DiscoveryError } from '../errors.ts';
import { pluginSourceReader } from '../plugins/reader.ts';
import { createRegistry } from '../providers/registry.ts';

// Extension point 1: a source reader turns repo files into neutral inventory rows. The planner asks
// for a kind and receives `{ source, workloads, storage }`. It never names a file format itself.
export const sourceReaders = createRegistry('source reader', ['read']);

sourceReaders.register({
  type: 'compose',
  read: (root, { path }, options) => readCompose(root, path, options),
});

// A self-contained overlay declares every workload itself, so this reader contributes no rows.
sourceReaders.register({
  type: 'overlay',
  read: async (_root, { configFile }) => ({ source: { kind: 'overlay', path: configFile }, workloads: [], storage: [] }),
});

function checkShape(result, type) {
  if (!result || result.source?.kind !== type || !Array.isArray(result.workloads) || !Array.isArray(result.storage)) {
    throw new DiscoveryError('SOURCE_RESPONSE', `The ${type} source reader returned an unexpected inventory shape.`);
  }
  return result;
}

export async function readSource(root, request = {}, options) {
  const type = request.kind ?? 'compose';
  // A reader plug-in is a type the machine installed. The overlay asks for it by name.
  const reader = type === 'plugin' ? await pluginSourceReader(root, request, options?.plugins)
    : sourceReaders.get(type, request.location);
  return checkShape(await reader.read(root, request, options), type);
}
