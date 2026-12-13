import { lstat, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Data, YamlNode } from '../compose/yaml.ts';
import type { SourceLocation } from '../errors.ts';
import type { Source } from '../frontends/contracts.ts';
import type { OverlayData, TemplateService } from './overlay.ts';
import { schemaLocation } from '../wiring/settings.ts';
import { Ajv, type ErrorObject } from 'ajv';
import schema from '../../schema/sandbox-v1alpha1.json' with { type: 'json' };
import next from '../../schema/sandbox-v1alpha2.json' with { type: 'json' };
import { decodeYaml, toData } from '../compose/yaml.ts';
import { DiscoveryError } from '../errors.ts';
import { confinedPath, isWithin, readText } from '../files.ts';
import { frontendFor, frontends, renderConfig } from '../frontends/index.ts';

type Key = string | number;
export interface Overlay<T = OverlayData> {
  data: T;
  file: string | null;
  version: string;
  at(...keys: Key[]): SourceLocation;
  node?(...keys: Key[]): YamlNode | undefined;
  frontend?: Source;
}
interface ReadOptions { check?: boolean; signal?: AbortSignal | undefined }
interface PathOptions { future?: boolean }

export const apiVersion = schema.properties.apiVersion.const;
export const defaultConfig = 'sandbox.yaml';
export const frontendDirectory = '.sbx';
export const maxConfigBytes = 512 * 1024;
// The version `init --detect` writes. It adds to v1alpha1 and changes nothing in it.
export const detectedVersion = next.properties.apiVersion.const;
const ajv = new Ajv({ allErrors: true, ownProperties: true, strict: true, strictRequired: false, strictTypes: false });
const validators = { [apiVersion]: ajv.compile<OverlayData>(schema), [detectedVersion]: ajv.compile<OverlayData>(next) };

const validateTemplate = ajv.compile<TemplateService>({ definitions: next.definitions, $ref: '#/definitions/templateService' });
export function isTemplate(value: Data): value is TemplateService {
  return validateTemplate(value);
}

export function fail(code: string, message: string, location?: SourceLocation): never {
  throw new DiscoveryError(code, message, location);
}

export function entries<T>(value?: Readonly<Record<string, T>>): [string, T][] {
  return value ? Object.entries(value) : [];
}
export function own<T>(object: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return object && Object.hasOwn(object, key) ? object[key] : undefined;
}

function versionOf(data: Data): Data | undefined {
  return data && typeof data === 'object' && !Array.isArray(data) ? own(data, 'apiVersion') : undefined;
}

function nodeAt(node: YamlNode, path: Key[]): YamlNode {
  for (const key of path) {
    const child: YamlNode | undefined = node.kind === 'mapping' ? node.entries.get(String(key))
      : node.kind === 'sequence' ? node.items[Number(key)] : undefined;
    if (!child) break;
    node = child;
  }
  return node;
}

// A frontend file is rendered by an evaluator that follows links, so it must be a regular file at
// its own path inside the tree.
async function frontendPath(root: string, candidate: string, fallback: SourceLocation): Promise<string> {
  if (!isWithin(root, candidate)) {
    fail('PATH_OUTSIDE_TREE', 'A frontend configuration file must be inside the selected tree.', fallback);
  }
  const path = await confinedPath(root, candidate, 'file', fallback);
  if (path !== candidate) fail('INVALID_FILE', 'A frontend configuration file must be a regular file, not a link.', fallback);
  return path;
}

// Rendered JSON has no source lines. A location names the source file and the JSON pointer of the value.
function jsonNodes(value: Data, file: string, count = { nodes: 0 }, path = '', depth = 0): YamlNode {
  const location = { file, line: 1, column: 1, path };
  if (++count.nodes > 50_000 || depth > 48) {
    fail('FRONTEND_OUTPUT', 'The rendered configuration exceeds the nesting or size limit.', location);
  }
  const child = (key: Key, item: Data): YamlNode =>
    jsonNodes(item, file, count, `${path}/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`, depth + 1);
  if (Array.isArray(value)) return { kind: 'sequence', items: value.map((item, index) => child(index, item)), location, via: [] };
  if (value === null || typeof value !== 'object') return { kind: 'scalar', value, location, via: [] };
  const entries = new Map<string, YamlNode>(Object.entries(value).map(([key, item]) => {
    const node = child(key, item);
    return [key, { ...node, keyLocation: node.location }];
  }));
  return { kind: 'mapping', entries, location, via: [] };
}

async function present(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return false;
  }
}

/** Every overlay file the tree holds, in the order discovery looks for them. */
export async function configFiles(root: string): Promise<string[]> {
  const names = [defaultConfig, join(frontendDirectory, defaultConfig),
    ...frontends.types().flatMap((type) => frontends.get(type).extensions)
      .map((extension) => join(frontendDirectory, 'sandbox' + extension))];
  const found = [];
  for (const name of names) if (await present(resolve(root, name))) found.push(name);
  return found;
}

/** Schema errors of overlay data under its own API version, or null when it fits. */
export function overlayErrors(data: Data): readonly ErrorObject[] | null {
  const version = versionOf(data);
  const validate = typeof version === 'string' ? own(validators, version) : undefined;
  return validate && validate(data) ? null : validate?.errors ?? [];
}

// `sandbox.yaml` at the root or under `.sbx/`, or one frontend file under `.sbx/`. Two of them would
// leave the choice to chance.
async function discover(root: string): Promise<string | undefined> {
  const found = await configFiles(root);
  if (found[1] !== undefined) {
    fail('CONFIG_AMBIGUOUS', `The tree holds ${found.join(' and ')}. Keep one, or choose one with --config.`,
      { file: found[1], line: 1, column: 1 });
  }
  return found[0];
}

/**
 * Reads the overlay as plain data. A file with a frontend extension is rendered to JSON first, and
 * that JSON is then treated exactly like a YAML overlay. `check: false` skips the schema, for `config render`.
 */
export function readOverlay(root: string, requested: string | undefined, options: ReadOptions & { check: false }): Promise<Overlay<Data>>;
export function readOverlay(root: string, requested?: string, options?: ReadOptions & { check?: true }): Promise<Overlay>;
export async function readOverlay(root: string, requested?: string, { check = true, signal }: ReadOptions = {}): Promise<Overlay<Data>> {
  const name = requested ?? await discover(root);
  const candidate = resolve(root, name ?? defaultConfig);
  const file = isWithin(root, candidate) ? relative(root, candidate) : candidate;
  const fallback = { file, line: 1, column: 1 };
  if (name === undefined) return { data: {}, file: null, version: apiVersion, at: () => fallback };
  let document: YamlNode;
  let frontend;
  if (frontendFor(candidate)) {
    const path = await frontendPath(root, candidate, fallback);
    const rendered = await renderConfig({ root, path, maxBytes: maxConfigBytes, signal });
    document = jsonNodes(rendered.data, file);
    frontend = rendered.source;
  } else {
    let path;
    if (requested === undefined) {
      path = await confinedPath(root, candidate, 'file', fallback);
    } else {
      try {
        path = await realpath(candidate);
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOTDIR' && error.code !== 'ENOENT') throw error;
        fail('PATH_NOT_FOUND', 'The selected overlay file does not exist.', fallback);
      }
    }
    if ([candidate, path].some((entry) => /^\.env(?:\.|$)/i.test(basename(entry)))) {
      fail('INVALID_OVERLAY', 'Use a YAML or JSON overlay file.', fallback);
    }
    document = decodeYaml(await readText(path, maxConfigBytes, fallback), file, { redactErrors: true });
  }
  const data = toData(document);
  const declared = versionOf(data);
  const version = typeof declared === 'string' ? declared : apiVersion;
  const at = (...keys: Key[]): SourceLocation => {
    const node = nodeAt(document, keys);
    return node.keyLocation ?? node.location;
  };
  if (check) {
    const validate = own(validators, version);
    if (!validate || (declared !== undefined && typeof declared !== 'string')) {
      fail('UNSUPPORTED_VERSION', 'This overlay API version is unsupported.', at('apiVersion'));
    }
    if (!validate(data)) {
      fail('INVALID_OVERLAY', `The overlay does not match the ${version} schema.`, schemaLocation(validate.errors?.filter(({ keyword }) => keyword !== 'propertyNames'), at));
    }
  }
  return { data, file, at, version, node: (...keys) => nodeAt(document, keys), ...(frontend && { frontend }) };
}

export async function projectPath(root: string, path: string, type: 'file' | 'directory' | 'path',
  location: SourceLocation, { future = false }: PathOptions = {}): Promise<string> {
  if (isAbsolute(path) || /[\x00-\x1f\\$]|^[\w+.-]+:/.test(path)) {
    fail('INVALID_PATH', 'Use a literal path relative to the selected tree.', location);
  }
  const candidate = resolve(root, path);
  if (!future) return relative(root, await confinedPath(root, candidate, type, location)) || '.';
  if (!isWithin(root, candidate)) fail('PATH_OUTSIDE_TREE', 'The path must be inside the selected tree.', location);
  // Build paths may be absent. Check the existing prefix and reject dangling links.
  let existing = root;
  const remainder = relative(root, candidate);
  if (!remainder) return relative(root, await confinedPath(root, root, type, location)) || '.';
  const parts = remainder.split(sep);
  for (const [index, part] of parts.entries()) {
    const next = resolve(existing, part);
    try {
      await lstat(next);
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
      return relative(root, resolve(existing, ...parts.slice(index))) || '.';
    }
    existing = await confinedPath(root, next, index === parts.length - 1 ? type : 'directory', location);
  }
  return relative(root, existing) || '.';
}
