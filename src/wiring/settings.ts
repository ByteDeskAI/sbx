import type { Layer, Locate, Machine, Settings, SettingsData, SettingsLayer, SettingsRequest } from './contracts.ts';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { Ajv, type ErrorObject, type ValidateFunction, type AnySchema } from 'ajv';
import schema from '../../schema/config-v1alpha1.json' with { type: 'json' };
import { commandName } from '../branding.ts';
import { type Data, type DataObject, type YamlNode, decodeYaml, toData } from '../compose/yaml.ts';
import { DiscoveryError, type SourceLocation } from '../errors.ts';
import { isWithin, readText } from '../files.ts';

export const settingsVersion = schema.properties.apiVersion.const;
export const sharedSettings = `.${commandName}/config.yaml`;
const maxSettingsBytes = 64 * 1024;
const ajv = new Ajv({ allErrors: true, ownProperties: true, strict: true, strictRequired: false, strictTypes: false });
const validate = ajv.compile<SettingsData>(schema);

function fail(code: string, message: string, location: SourceLocation): never { throw new DiscoveryError(code, message, location); }
const isMap = (value: Data | undefined): value is DataObject => typeof value === 'object' && value !== null && !Array.isArray(value);
export function own<T extends object, K extends keyof T>(object: T, key: K): T[K] | undefined;
export function own(object: Data | undefined, key: string): Data | undefined;
export function own(object: Data | undefined, key: string): Data | undefined {
  return isMap(object) && Object.hasOwn(object, key) ? object[key] : undefined;
}

/** The machine settings file. `XDG_CONFIG_HOME` counts only when absolute, as the XDG rules say. */
export function machineSettings({ configHome, env = process.env, home = homedir() }: Machine = {}): string {
  const config = env['XDG_CONFIG_HOME'] ?? '';
  const base = configHome ?? (isAbsolute(config) ? config : join(home, '.config'));
  return join(base, commandName, 'config.yaml');
}

function nodeAt(node: YamlNode, path: readonly string[]): YamlNode {
  for (const key of path) {
    const next: YamlNode | undefined = node.kind === 'mapping' ? node.entries.get(key)
      : node.kind === 'sequence' ? node.items[Number(key)] : undefined;
    if (!next) break;
    node = next;
  }
  return node;
}

const pointer = (path: string) => path.split('/').slice(1).map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~'));

// The deepest schema error names the field to fix.
export function schemaLocation(errors: readonly ErrorObject[] | null | undefined, at: Locate): SourceLocation {
  const candidates = (errors ?? []).filter(({ keyword }) => !['if', 'oneOf', 'anyOf'].includes(keyword))
    .map(({ keyword, instancePath, params }) => {
      const path = pointer(instancePath);
      const property: unknown = params[keyword === 'additionalProperties' ? 'additionalProperty' : 'propertyName'];
      if (typeof property === 'string') path.push(property);
      return path;
    });
  candidates.sort((a, b) => b.length - a.length);
  return at(...candidates[0] ?? []);
}

// What each layer may hold. Only the machine and the private file may say where an engine is.
// Both live outside every checkout, so no file in a repo can define an instance at all.
function checkLayer(layer: Layer, data: Data, at: Locate): void {
  if (layer === 'shared' && own(data, 'providers') !== undefined) {
    fail('PROVIDER_LOCATION', 'Shared repo settings can name a provider instance or type. Only machine or private ' +
      'settings can define an instance or say where an engine is.', at('providers'));
  }
  if (layer === 'shared' && own(data, 'tools') !== undefined) {
    fail('SETTINGS_SCOPE', 'Shared repo settings cannot say where a frontend evaluator is. Set `tools` in machine or ' +
      'private settings.', at('tools'));
  }
  if (layer === 'shared' && own(data, 'ai') !== undefined) {
    fail('SETTINGS_SCOPE', 'Shared repo settings cannot turn an agent on or choose one. Set `ai` in machine or private ' +
      'settings.', at('ai'));
  }
  if (layer === 'shared' && own(data, 'spi') !== undefined) {
    fail('SETTINGS_SCOPE', 'Shared repo settings cannot enable or bind Harness SPI contracts. Set `spi` in machine or ' +
      'private settings.', at('spi'));
  }
  if (layer !== 'global' && own(data, 'defaults') !== undefined) {
    fail('SETTINGS_SCOPE', 'Only machine settings can set the default instance of a type.', at('defaults'));
  }
  const sets: [Data | undefined, string[]][] = [[own(data, 'bindings'), ['bindings']]];
  const profiles = own(data, 'profiles');
  if (isMap(profiles)) {
    for (const [name, profile] of Object.entries(profiles)) {
      sets.push([own(profile, 'bindings'), ['profiles', name, 'bindings']]);
    }
  }
  for (const [bindings, path] of sets) {
    for (const [port, binding] of Object.entries(isMap(bindings) ? bindings : {})) {
      const extra = isMap(binding) ? Object.keys(binding).find((key) => key !== 'type') : undefined;
      if (extra !== undefined) {
        fail('PROVIDER_LOCATION', 'A binding can only name a provider instance or type. Define the instance and its ' +
          'location under `providers` in machine or private settings.', at(...path, port, extra));
      }
    }
  }
}

function parse(layer: Layer, file: string, text: string): SettingsLayer {
  const document = decodeYaml(text, file, { redactErrors: true });
  const data = toData(document);
  const at = (...keys: string[]) => {
    const node = nodeAt(document, keys);
    return node.keyLocation ?? node.location;
  };
  if (own(data, 'apiVersion') !== undefined && own(data, 'apiVersion') !== settingsVersion) {
    fail('UNSUPPORTED_VERSION', 'This settings API version is unsupported.', at('apiVersion'));
  }
  checkLayer(layer, data, at);
  if (!validate(data)) {
    fail('INVALID_SETTINGS', `The settings file does not match the ${settingsVersion} schema.`,
      schemaLocation(validate.errors, at));
  }
  return { layer, file, data, at };
}

function missing(error: unknown, links = false): boolean {
  return error instanceof Error && 'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR' || (links && error.code === 'ELOOP'));
}

async function present(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

// The repo settings file is a regular file at its fixed path inside the tree. A link could point
// the reader at a file the repo does not hold, so any link on the way is refused.
async function repoLayer(layer: 'shared', root: string, file: string): Promise<SettingsLayer | null> {
  const path = join(root, file);
  const location = { file, line: 1, column: 1 };
  if (!await present(path)) return null;
  let canonical;
  try {
    canonical = await realpath(path);
  } catch (error) {
    if (!missing(error, true)) throw error;
  }
  if (canonical !== path) {
    if (canonical && !isWithin(root, canonical)) {
      fail('PATH_OUTSIDE_TREE', 'A repo settings file must be inside the selected tree.', location);
    }
    fail('INVALID_FILE', 'A repo settings file must be a regular file, not a link.', location);
  }
  return parse(layer, file, await readText(path, maxSettingsBytes, location));
}

/**
 * The private settings of one checkout. They sit beside the machine file, keyed by the tree's real
 * path, so nothing a repo holds can supply them.
 */
export function privateSettings(root: string, machine?: Machine): string {
  return join(dirname(machineSettings(machine)), 'trees', createHash('sha256').update(root).digest('hex') + '.yaml');
}

// Machine-owned files belong to the operator, who may keep them behind a link.
async function machineLayer(layer: 'global' | 'private', path: string): Promise<SettingsLayer | null> {
  if (!await present(path)) return null;
  const location = { file: path, line: 1, column: 1 };
  let canonical;
  try {
    canonical = await realpath(path);
  } catch (error) {
    if (!missing(error, true)) throw error;
    fail('INVALID_FILE', 'The settings file could not be resolved.', location);
  }
  return parse(layer, path, await readText(canonical, maxSettingsBytes, location));
}

/**
 * Reads the settings files as static data. Nothing else is read: the machine file, the tree's
 * private file beside it, and one fixed path under the tree. An absent file is an empty layer.
 * `shared: false` leaves the checkout unread, for cleanup.
 * @returns {Promise<{global: object | null, shared: object | null, private: object | null, paths: object}>}
 */
export async function readSettings({ root, shared = true, ...machine }: SettingsRequest = {}): Promise<Settings> {
  const paths = {
    global: machineSettings(machine), shared: root && shared ? sharedSettings : null,
    private: root ? privateSettings(root, machine) : null,
  };
  return {
    paths,
    global: await machineLayer('global', paths.global),
    shared: paths.shared && root ? await repoLayer('shared', root, sharedSettings) : null,
    private: paths.private ? await machineLayer('private', paths.private) : null,
  };
}

interface ProviderSchema { readonly settings?: AnySchema }
const optionSchemas = new WeakMap<ProviderSchema, ValidateFunction<unknown>>();

/** Checks an instance's options against the schema its provider type owns. */
export function optionErrors<T>(provider: ProviderSchema, options: T): readonly ErrorObject[] | null {
  let check = optionSchemas.get(provider);
  if (!check) {
    check = ajv.compile<unknown>(provider.settings ?? { type: 'object', additionalProperties: false });
    optionSchemas.set(provider, check);
  }
  return check(options) ? null : check.errors ?? [];
}
