import { checkRunners } from '../checks/index.ts';
import { DiscoveryError } from '../errors.ts';
import { imageSources } from '../images/index.ts';
import { recipeProviders } from '../recipes/index.js';
import { RunError } from '../run/errors.ts';
import { evidenceSources } from '../run/ownership.js';
import { secretSources } from '../secrets/index.js';
import { seeders } from '../seed/index.ts';
import { sourceReaders } from '../sources/index.js';
import { stores } from '../store/index.js';
import { evidencePort, isLocated, layerOrder, loadWiring, openInstance, ports, resolveEvidence, resolvePort } from './index.js';

export const wiringVersion = 1;

// Every other port, in report order. Settings bind the evidence port. They cannot bind the rest yet.
const fixedPorts = [sourceReaders, recipeProviders, seeders, evidenceSources, imageSources, secretSources, checkRunners, stores];
const fileLayers = ['global', 'shared', 'private'];

const files = ({ settings }) => fileLayers.filter((layer) => settings.paths[layer])
  .map((layer) => ({ layer, file: settings.paths[layer], present: Boolean(settings[layer]) }));

function attempt(wiring, port) {
  try {
    if (port === evidencePort.name) {
      const { type, binding, source, overridden } = resolveEvidence(wiring);
      return { bound: { type, binding, source, overridden } };
    }
    const { instance, source, binding, located, supported, overridden } = resolvePort(wiring, port);
    return { bound: { instance: instance.name, type: instance.type, binding, source, located, supported, overridden } };
  } catch (error) {
    if (!(error instanceof DiscoveryError)) throw error;
    return { bound: null, error: { code: error.code, message: error.message, location: error.location } };
  }
}

function ignoredBindings({ settings }) {
  const ignored = [];
  for (const layer of fileLayers.map((name) => settings[name]).filter(Boolean)) {
    const sets = [[layer.data.bindings, ['bindings']], ...Object.entries(layer.data.profiles ?? {})
      .map(([name, profile]) => [profile.bindings, ['profiles', name, 'bindings']])];
    for (const [bindings, path] of sets) {
      for (const port of Object.keys(bindings ?? {}).filter((name) => !Object.hasOwn(ports, name) && name !== evidencePort.name)) {
        ignored.push({ port, path: [...path, port].join('.'), source: { layer: layer.layer, ...layer.at(...path, port) } });
      }
    }
  }
  return ignored;
}

/** `providers ls`: every port, the types registered for it, the instances, and what is bound from where. */
export async function listProviders(options) {
  const wiring = await loadWiring(options);
  const { registry, instances } = wiring;
  const typesFor = (capability) => registry.types().filter((type) => registry.get(type).capabilities?.includes(capability));
  const bound = Object.keys(ports)
    .map((port) => ({ port, configurable: true, types: typesFor(ports[port].needs), ...attempt(wiring, port) }));
  return {
    version: wiringVersion, tree: wiring.root, profile: wiring.profile, files: files(wiring),
    ports: [
      ...bound, ...fixedPorts.map((fixed) => (fixed.port === evidencePort.name
        ? { port: fixed.port, configurable: true, types: wiring.evidence.types(), ...attempt(wiring, fixed.port) }
        : { port: fixed.port, configurable: false, types: fixed.types() })),
    ],
    instances: [...instances.values()].map(({ name, type, options, source }) => {
      const provider = registry.has(type) ? registry.get(type) : undefined;
      return {
        name, type, known: Boolean(provider), source, options,
        located: Boolean(provider) && isLocated(provider, options),
        capabilities: [...provider?.capabilities ?? []],
        ports: bound.filter((entry) => entry.bound?.instance === name).map(({ port }) => port),
      };
    }),
    ignored: ignoredBindings(wiring),
  };
}

// Opens one instance and asks who it is. Nothing is created, started or removed.
async function probe(wiring, instance) {
  const { name, type, source } = instance;
  const provider = wiring.registry.get(type, source.file && { file: source.file, line: source.line, column: source.column });
  const result = { instance: name, type, source, capabilities: [...provider.capabilities ?? []] };
  let runtime;
  try {
    runtime = openInstance(wiring, instance);
    if (!runtime) return { ...result, status: 'missing', code: 'ENGINE_SOCKET_REQUIRED' };
    if (typeof runtime.capabilities === 'function') result.capabilities = runtime.capabilities();
    if (typeof runtime.identify === 'function') {
      const identity = await runtime.identify();
      // An engine may say more about itself, such as which local cluster tool it found and what it cannot enforce.
      const details = typeof runtime.describe === 'function' ? await runtime.describe() : undefined;
      return { ...result, status: 'ready', identity, ...(details && { details }) };
    }
    return provider.workloads !== 'native' || ['darwin', 'linux'].includes(process.platform)
      ? { ...result, status: 'ready' } : { ...result, status: 'missing', code: 'NATIVE_PLATFORM_UNSUPPORTED' };
  } catch (error) {
    if (!(error instanceof RunError) && !(error instanceof DiscoveryError)) throw error;
    return { ...result, status: 'missing', code: error.code, message: error.message };
  } finally {
    runtime?.close?.();
  }
}

/** `providers test [<instance>]`: probes one named instance, or each instance bound to a port. */
export async function testProviders(options, name) {
  const wiring = await loadWiring(options);
  if (name !== undefined && !wiring.instances.has(name)) {
    throw new DiscoveryError('PROVIDER_UNBOUND', `No provider instance is named "${name}".`);
  }
  const targets = name === undefined
    ? [...new Set(Object.keys(ports).map((port) => resolvePort(wiring, port).instance))] : [wiring.instances.get(name)];
  const results = [];
  for (const instance of targets) results.push(await probe(wiring, instance));
  return { version: wiringVersion, tree: wiring.root, profile: wiring.profile, results };
}

// Layers replace each other by unit: one instance, one default, one binding.
const unitOf = (path) => path.slice(0, path[0] === 'profiles' ? 4 : 2).join('.');
const isMap = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function leaves(layer, at, data, path = []) {
  if (isMap(data) && Object.keys(data).length) {
    return Object.entries(data).flatMap(([key, value]) => leaves(layer, at, value, [...path, key]));
  }
  return path.length < 2 ? [] : [{ path: path.join('.'), unit: unitOf(path), value: data, layer, ...at(...path) }];
}

function settingValues({ settings, instances, flags, profile }) {
  const none = () => ({});
  const flagData = {
    providers: Object.fromEntries(Object.values(flags).map(({ type, options }) => [type, { type, ...options }])),
    bindings: Object.fromEntries(Object.entries(flags).map(([port, { type }]) => [port, type])),
  };
  const builtinData = {
    providers: Object.fromEntries([...instances.values()].filter(({ source }) => source.layer === 'builtin')
      .map(({ name, type }) => [name, { type }])),
    bindings: Object.fromEntries(Object.entries(ports).map(([port, spec]) => [port, spec.default])),
  };
  const values = [
    ...leaves('flag', none, flagData),
    ...['private', 'shared', 'global'].flatMap((name) => {
      const { apiVersion: _api, ...data } = settings[name]?.data ?? {};
      return leaves(name, settings[name]?.at, data);
    }),
    ...leaves('builtin', none, builtinData),
  ];
  const rank = (layer) => layerOrder.indexOf(layer);
  // The selected profile is a layer of its own: a port it binds replaces that port's binding in every file.
  const profiled = (unit) => profile != null && unit.startsWith('bindings.') &&
    values.some((other) => other.unit === `profiles.${profile}.${unit}`);
  return values.map(({ unit, ...value }) => ({
    ...value,
    ...((values.some((other) => other.unit === unit && rank(other.layer) < rank(value.layer)) ||
      (value.layer !== 'flag' && profiled(unit))) && { overridden: true }),
  })).sort((a, b) => a.path.localeCompare(b.path) || rank(a.layer) - rank(b.layer));
}

/**
 * `config explain [<setting>]`: every setting with the layer and file position that set it, and
 * the binding each port resolves to. Settings hold names and locations, never secrets.
 */
export async function explainSettings(options, setting) {
  const wiring = await loadWiring(options);
  const within = (path) => setting === undefined || path === setting || path.startsWith(setting + '.') ||
    setting.startsWith(path + '.');
  const values = settingValues(wiring).filter(({ path }) => within(path));
  const bindings = Object.fromEntries(Object.keys(ports).filter((port) => within('bindings') && within('bindings.' + port))
    .map((port) => [port, attempt(wiring, port)]));
  if (!values.length && !Object.keys(bindings).length) {
    throw new DiscoveryError('SETTING_NOT_FOUND', `No setting is named "${setting}".`);
  }
  return {
    version: wiringVersion, tree: wiring.root, profile: wiring.profile, precedence: layerOrder, files: files(wiring),
    values, bindings,
  };
}
