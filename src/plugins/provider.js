import { isWithin } from '../files.js';
import { createRegistry } from '../providers/registry.ts';
import { fail } from './errors.js';
import { startPlugin } from './host.js';
import { ports } from './protocol.js';
import { conformancePassed, listPlugins, openPluginStore } from './store.js';

// Under a grant, only the reviewed version of a plug-in starts. This runs before the host
// re-hashes the directory, so approved hash, install record and files on disk all agree.
function requirePin({ name, version, sha256 }, pins) {
  if (pins && !pins.some((pin) => pin.name === name && pin.version === version && pin.sha256 === sha256)) {
    fail('TRUST_PLUGIN', `The plug-in "${name}" is outside the approved grant. Review the plan again.`, { plugin: name });
  }
}

/**
 * A provider backed by an installed plug-in. This is the one adapter between a port and the host,
 * for every plug-in kind. `open` starts the plug-in and returns a session with one function per
 * method of its port. Each function sends its params and returns a reply already checked against
 * the method's schema. The caller keeps every decision about what to do with that data.
 */
export function pluginProvider(plugin, { pins, limits, signal } = {}) {
  const { name, kind, version, sha256 } = plugin;
  const { methods } = ports[kind];
  return {
    type: name, kind, plugin: { name, kind, version, sha256 }, installed: plugin,
    async open() {
      requirePin(plugin, pins);
      const session = await startPlugin(plugin, { limits, signal });
      const missing = Object.keys(methods).filter((method) => !methods[method].optional && !session.methods.includes(method));
      if (missing.length) {
        await session.close();
        fail('PLUGIN_PROTOCOL', `The plug-in "${name}" does not offer ${missing.join(', ')}.`, { plugin: name });
      }
      const calls = Object.entries(methods).map(([method, table]) => [method, (params, options) => {
        // The core's own request is held to the published schema too.
        if (!table.request(params)) throw new TypeError(`The ${method} request does not match the plug-in protocol.`);
        return session.call(method, params, { ...table, ...options });
      }]);
      const { manifest, stderr, close, call } = session;
      return { manifest, offers: (method) => session.methods.includes(method), stderr, close, call, ...Object.fromEntries(calls) };
    },
  };
}

/** Every installed plug-in of one kind, registered by name as a provider type of that port. */
export async function pluginRegistry(store, kind, options) {
  const registry = createRegistry(`${ports[kind].port} plug-in`, ['open']);
  for (const plugin of await listPlugins(store)) {
    if (plugin.kind === kind) registry.register(pluginProvider(plugin, options));
  }
  return registry;
}

// A checkout cannot bring its own store, or it would install plug-ins by being cloned.
export async function machineStore(storePath, roots = [], location) {
  const store = await openPluginStore(storePath);
  if (store && roots.some((checkout) => isWithin(checkout, store))) {
    fail('PLUGIN_STORE', 'Keep the plug-in store outside the checkout.', { location });
  }
  return store;
}

const untested = (name, location) => fail('PLUGIN_UNTESTED',
  `The plug-in "${name}" has not passed the conformance tests of its port. Run plugin test ${name}.`, { plugin: name, location });

/**
 * The plug-in a port may use under one name: installed on this machine, inside the grant when one
 * applies, and passed by `plugin test` at its current hash. `plugins` is `{ store, roots, pins }`.
 */
export async function selectPlugin(kind, name, { store: storePath, roots, location, ...options } = {}) {
  const store = await machineStore(storePath, roots, location);
  const registry = await pluginRegistry(store ?? storePath, kind, options);
  if (!registry.has(name)) {
    // A repo can ask for a plug-in by name. Only the machine can install one.
    fail('PLUGIN_NOT_INSTALLED', `No ${kind} plug-in named "${name}" is installed on this machine. Review it, then run plugin add.`,
      { location });
  }
  const provider = registry.get(name);
  requirePin(provider.plugin, options.pins);
  if (!await conformancePassed(store, provider.plugin)) untested(name, location);
  return provider;
}

/** Every installed plug-in of one kind that passed `plugin test`, by name. A port that uses them all starts here. */
export async function passedPlugins(kind, { store: storePath, roots, location, ...options } = {}) {
  const store = await machineStore(storePath, roots, location);
  if (!store) return [];
  const registry = await pluginRegistry(store, kind, options);
  const passed = [];
  for (const name of registry.types()) {
    if (await conformancePassed(store, registry.get(name).plugin)) passed.push(registry.get(name));
  }
  return passed;
}

/** Whether a name belongs to an installed plug-in of this kind, tested or not. */
export async function hasPlugin(kind, name, { store: storePath, roots, location } = {}) {
  const store = await machineStore(storePath, roots, location);
  return Boolean(store) && (await listPlugins(store)).some((plugin) => plugin.kind === kind && plugin.name === name);
}
