import type { Frontend, Request, Rendering, Tool } from './contracts.ts';
import type { Machine } from '../wiring/contracts.ts';
import type { SourceLocation } from '../errors.ts';
import type { Catalog } from '../providers/registry.ts';
import { isData } from '../data.ts';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, relative } from 'node:path';
import { DiscoveryError } from '../errors.ts';
import { isWithin, readText } from '../files.ts';
import { createRegistry } from '../providers/registry.ts';
import { executableIdentity } from '../trust/identity.js';
import { readSettings } from '../wiring/settings.ts';
import { cue } from './cue.ts';
import { runTool } from './host.ts';
import { jsonnet } from './jsonnet.ts';
import { pkl } from './pkl.ts';

// A frontend turns one richer configuration file into plain JSON by running an evaluator. sbx
// checks, plans, reviews and approves only that JSON.
export const frontends = createRegistry<Frontend>('frontend', ['render']);
for (const frontend of [cue, jsonnet, pkl]) frontends.register(frontend);

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
function fail(code: string, message: string, location: SourceLocation): never { throw new DiscoveryError(code, message, location); };

/** The frontend that reads a file, chosen by its extension. */
export function frontendFor(file: string, registry: Catalog<Frontend> = frontends.snapshot()): Readonly<Frontend> | undefined {
  const extension = extname(file);
  return registry.types().map((type) => registry.get(type)).find(({ extensions }) => extensions.includes(extension));
}

/**
 * The evaluator for one frontend type. Only machine and private settings may name it, and both
 * live outside the checkout. Its path is never searched for, and it is hashed before each use.
 */
export async function frontendTool(type: string, root: string, location: SourceLocation, machine?: Machine): Promise<Tool> {
  const settings = await readSettings({ root, ...machine });
  const layer = [settings.private, settings.global].find((entry) => entry?.data.tools?.[type]);
  const selected = layer?.data.tools?.[type];
  if (!layer || !selected) {
    fail('FRONTEND_UNAVAILABLE', `No ${type} evaluator is set up on this machine. Set \`tools.${type}.path\` in ` +
      `${settings.paths.global}.`, location);
  }
  const at = layer.at('tools', type, 'path');
  const identity: Tool | undefined = await executableIdentity(selected.path, 'FRONTEND_UNAVAILABLE', (real: string) => {
    if (isWithin(root, real)) fail('FRONTEND_UNAVAILABLE', 'A frontend evaluator must live outside the tree.', at);
  }, at);
  if (!identity) fail('FRONTEND_UNAVAILABLE', 'Could not verify the evaluator.', at);
  return { path: identity.path, sha256: identity.sha256 };
}

async function withScratch<T>(effect: (scratch: string) => Promise<T>): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), 'sbx-frontend-'));
  try {
    return await effect(scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Renders a configuration file that is already known to be a regular file inside the tree.
 * A grant pins the source, tool and output digests.
 */
export async function renderConfig({ root, path, maxBytes, timeoutMs, signal, machine }: Request, registry: Catalog<Frontend> = frontends.snapshot()): Promise<Rendering> {
  const file = relative(root, path);
  const location = { file, line: 1, column: 1 };
  const frontend = frontendFor(path, registry);
  if (!frontend) fail('FRONTEND_UNAVAILABLE', 'No evaluator handles this file.', location);
  const tool = await frontendTool(frontend.type, root, location, machine);
  const sourceSha256 = sha256(await readText(path, maxBytes, location));
  const text = await withScratch((scratch) => frontend.render({
    root, file: path, tool: tool.path, scratch, maxBytes, timeoutMs, signal, location,
  }));
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof RangeError)) throw error;
    fail('FRONTEND_OUTPUT', `The ${frontend.type} evaluator did not write JSON.`, location);
  }
  if (!isData(data)) fail('FRONTEND_OUTPUT', 'Expected JSON data.', location);
  const source = { type: frontend.type, file, sourceSha256, renderedSha256: sha256(text), tool };
  return { type: frontend.type, data, text, source };
}

/** The version an evaluator reports, or null when it does not say. */
export async function toolVersion(type: string, tool: string): Promise<string | null> {
  const args = frontends.get(type).version;
  if (!args) return null;
  try {
    const text = await withScratch((scratch) => runTool({
      type, tool, args, cwd: scratch, env: { HOME: scratch }, maxBytes: 4096, timeoutMs: 10_000,
    }));
    return /\bv?(\d+\.\d+(?:\.\d+)?[\w.+-]*)/.exec(text)?.[1] ?? null;
  } catch (error) {
    if (!(error instanceof DiscoveryError)) throw error;
    return null;
  }
}
