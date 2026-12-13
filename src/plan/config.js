import { lstat, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import Ajv from 'ajv';
import schema from '../../schema/sandbox-v1alpha1.json' with { type: 'json' };
import next from '../../schema/sandbox-v1alpha2.json' with { type: 'json' };
import { decodeYaml, toData } from '../compose/yaml.ts';
import { DiscoveryError } from '../errors.ts';
import { confinedPath, isWithin, readText } from '../files.ts';
import { frontendFor, frontends, renderConfig } from '../frontends/index.js';

export const apiVersion = schema.properties.apiVersion.const;
export const defaultConfig = 'sandbox.yaml';
export const frontendDirectory = '.sbx';
export const maxConfigBytes = 512 * 1024;
// The version `init --detect` writes. It adds to v1alpha1 and changes nothing in it.
export const detectedVersion = next.properties.apiVersion.const;
const ajv = new Ajv({ allErrors: true, ownProperties: true, strict: true, strictRequired: false, strictTypes: false });
const validators = { [apiVersion]: ajv.compile(schema), [detectedVersion]: ajv.compile(next) };

export function fail(code, message, location) {
  throw new DiscoveryError(code, message, location);
}

export const entries = (value) => Object.entries(value ?? {});
export const own = (object, key) => Object.hasOwn(object ?? {}, key) ? object[key] : undefined;

function nodeAt(node, path) {
  for (const key of path) {
    const next = node?.entries?.get(String(key)) ?? node?.items?.[Number(key)];
    if (!next) break;
    node = next;
  }
  return node;
}

function pointer(path) {
  return path.split('/').slice(1).map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~'));
}

function schemaLocation(document, validate) {
  const errors = validate.errors.filter(({ keyword }) => !['if', 'oneOf', 'anyOf', 'propertyNames'].includes(keyword));
  const candidates = errors.map(({ keyword, instancePath, params }) => ({
    path: pointer(instancePath),
    property: keyword === 'additionalProperties' ? params.additionalProperty : params.propertyName,
  }));
  candidates.sort((a, b) => (b.path.length + Number(b.property !== undefined)) -
    (a.path.length + Number(a.property !== undefined)));
  const best = candidates[0];
  if (!best) return document.location;
  const node = nodeAt(document, best.property === undefined ? best.path : [...best.path, best.property]);
  return node.keyLocation ?? node.location;
}

// A frontend file is rendered by an evaluator that follows links, so it must be a regular file at
// its own path inside the tree.
async function frontendPath(root, candidate, fallback) {
  if (!isWithin(root, candidate)) {
    fail('PATH_OUTSIDE_TREE', 'A frontend configuration file must be inside the selected tree.', fallback);
  }
  const path = await confinedPath(root, candidate, 'file', fallback);
  if (path !== candidate) fail('INVALID_FILE', 'A frontend configuration file must be a regular file, not a link.', fallback);
  return path;
}

// Rendered JSON has no source lines. A location names the source file and the JSON pointer of the value.
function jsonNodes(value, file, count = { nodes: 0 }, path = '', depth = 0) {
  const location = { file, line: 1, column: 1, path };
  if (++count.nodes > 50_000 || depth > 48) {
    fail('FRONTEND_OUTPUT', 'The rendered configuration exceeds the nesting or size limit.', location);
  }
  const child = (key, item) =>
    jsonNodes(item, file, count, `${path}/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`, depth + 1);
  if (Array.isArray(value)) return { kind: 'sequence', items: value.map((item, index) => child(index, item)), location, via: [] };
  if (value === null || typeof value !== 'object') return { kind: 'scalar', value, location, via: [] };
  const entries = new Map(Object.entries(value).map(([key, item]) => {
    const node = child(key, item);
    return [key, { ...node, keyLocation: node.location }];
  }));
  return { kind: 'mapping', entries, location, via: [] };
}

async function present(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return false;
  }
}

/** Every overlay file the tree holds, in the order discovery looks for them. */
export async function configFiles(root) {
  const names = [defaultConfig, join(frontendDirectory, defaultConfig),
    ...frontends.types().flatMap((type) => frontends.get(type).extensions)
      .map((extension) => join(frontendDirectory, 'sandbox' + extension))];
  const found = [];
  for (const name of names) if (await present(resolve(root, name))) found.push(name);
  return found;
}

/** Schema errors of overlay data under its own API version, or null when it fits. */
export function overlayErrors(data) {
  const validate = validators[own(data, 'apiVersion')];
  return validate && validate(data) ? null : validate?.errors ?? [];
}

// `sandbox.yaml` at the root or under `.sbx/`, or one frontend file under `.sbx/`. Two of them would
// leave the choice to chance.
async function discover(root) {
  const found = await configFiles(root);
  if (found.length > 1) {
    fail('CONFIG_AMBIGUOUS', `The tree holds ${found.join(' and ')}. Keep one, or choose one with --config.`,
      { file: found[1], line: 1, column: 1 });
  }
  return found[0];
}

/**
 * Reads the overlay as plain data. A file with a frontend extension is rendered to JSON first, and
 * that JSON is then treated exactly like a YAML overlay. `check: false` skips the schema, for `config render`.
 */
export async function readOverlay(root, requested, { check = true, signal } = {}) {
  const name = requested ?? await discover(root);
  const candidate = resolve(root, name ?? defaultConfig);
  const file = isWithin(root, candidate) ? relative(root, candidate) : candidate;
  const fallback = { file, line: 1, column: 1 };
  if (name === undefined) return { data: {}, file: null, version: apiVersion, at: () => fallback };
  let document;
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
        if (!['ENOTDIR', 'ENOENT'].includes(error.code)) throw error;
        fail('PATH_NOT_FOUND', 'The selected overlay file does not exist.', fallback);
      }
    }
    if ([candidate, path].some((entry) => /^\.env(?:\.|$)/i.test(basename(entry)))) {
      fail('INVALID_OVERLAY', 'Use a YAML or JSON overlay file.', fallback);
    }
    document = decodeYaml(await readText(path, maxConfigBytes, fallback), file, { redactErrors: true });
  }
  const data = toData(document);
  const version = typeof own(data, 'apiVersion') === 'string' ? data.apiVersion : apiVersion;
  const at = (...keys) => {
    const node = nodeAt(document, keys);
    return node.keyLocation ?? node.location;
  };
  if (check) {
    if (own(data, 'apiVersion') !== undefined && !Object.hasOwn(validators, own(data, 'apiVersion'))) {
      fail('UNSUPPORTED_VERSION', 'This overlay API version is unsupported.', at('apiVersion'));
    }
    const validate = validators[version];
    if (!validate(data)) {
      fail('INVALID_OVERLAY', `The overlay does not match the ${version} schema.`, schemaLocation(document, validate));
    }
  }
  return { data, file, at, version, node: (...keys) => nodeAt(document, keys), ...(frontend && { frontend }) };
}

export async function projectPath(root, path, type, location, { future = false } = {}) {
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
      if (error.code !== 'ENOENT') throw error;
      return relative(root, resolve(existing, ...parts.slice(index))) || '.';
    }
    existing = await confinedPath(root, next, index === parts.length - 1 ? type : 'directory', location);
  }
  return relative(root, existing) || '.';
}
