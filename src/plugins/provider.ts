import type { SourceLocation } from '../errors.ts';
import type { Catalog } from '../providers/registry.ts';
import type { HostOptions } from './host.ts';
import type { CallLimits, Session } from './methods.ts';
import type { Method, PluginKind } from './protocol.ts';
import type { Pin, Installation } from './store.ts';
import { isWithin } from '../files.js';
import { createRegistry } from '../providers/registry.ts';
import { fail } from './errors.ts';
import { startPlugin } from './host.ts';
import { ports } from './protocol.ts';
import { conformancePassed, listPlugins, openPluginStore } from './store.ts';

export interface Options extends HostOptions {
  readonly pins?: readonly Pin[];
  readonly roots?: readonly string[];
  readonly location?: SourceLocation;
  readonly store?: string;
}
export interface PluginProvider<K extends PluginKind> {
  readonly type: string;
  readonly kind: K;
  readonly plugin: Pin & { readonly kind: K };
  readonly installed: Installation;
  open(): Promise<Session<K>>;
}
function matches<K extends PluginKind>(installation: Installation, kind: K): installation is Installation & { kind: K } {
  return installation.kind === kind;
}

// The host installs wrappers only from the published schema table. Each wrapper
// validates the request and reply. Check the complete method set before exposure.
function complete<K extends PluginKind>(kind: K, value: object): value is Session<K> {
  return ['close', 'call', 'stderr', 'offers', ...Object.keys(ports[kind].methods)]
    .every(name => Object.hasOwn(value, name) && typeof Reflect.get(value, name) === 'function');
}

// Under a grant, only the reviewed version of a plug-in starts. This runs before the host
// re-hashes the directory, so approved hash, install record and files on disk all agree.
function requirePin({ name, version, sha256 }: Pin, pins?: readonly Pin[]) {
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
export function pluginProvider<K extends PluginKind>(plugin: Installation & { kind: K },
  { pins, limits, signal }: Options = {}): PluginProvider<K> {
  const { name, kind, version, sha256 } = plugin;
  const methods: Readonly<Record<string, Method>> = ports[kind].methods;
  return {
    type: name, kind, plugin: { name, kind, version, sha256 }, installed: plugin,
    async open(): Promise<Session<K>> {
      requirePin(plugin, pins);
      const session = await startPlugin(plugin, { ...(limits && { limits }), ...(signal && { signal }) });
      const missing = Object.keys(methods).filter((method) => !methods[method]?.optional && !session.methods.includes(method));
      if (missing.length) {
        await session.close();
        fail('PLUGIN_PROTOCOL', `The plug-in "${name}" does not offer ${missing.join(', ')}.`, { plugin: name });
      }
      const calls = Object.entries(methods).map(([method, table]) => [method, (params: unknown, options?: CallLimits) => {
        // The core's own request is held to the published schema too.
        if (!table.request(params)) throw new TypeError(`The ${method} request does not match the plug-in protocol.`);
        return session.call(method, params, { validate: table.validate,
          ...(options?.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }) });
      }] as const);
      const { manifest, stderr, close, call } = session;
      const bound = { manifest, offers: (method: string): boolean => session.methods.includes(method),
        stderr, close, call, ...Object.fromEntries(calls) };
      if (!complete(kind, bound)) {
        await close();
        fail('PLUGIN_PROTOCOL', 'The plug-in session is incomplete.', { plugin: name });
      }
      Object.freeze(bound);
      return bound;
    },
  };
}

/** Every installed plug-in of one kind, registered by name as a provider type of that port. */
export async function pluginRegistry<K extends PluginKind>(store: string | undefined, kind: K,
  options?: Options): Promise<Catalog<PluginProvider<K>>> {
  const registry = createRegistry<PluginProvider<K>>(`${ports[kind].port} plug-in`, ['open']);
  for (const plugin of await listPlugins(store)) {
    if (matches(plugin, kind)) registry.register(pluginProvider(plugin, options));
  }
  return registry.snapshot();
}

// A checkout cannot bring its own store, or it would install plug-ins by being cloned.
export async function machineStore(storePath: string | undefined, roots: readonly string[] = [], location?: SourceLocation): Promise<string | null> {
  const store = await openPluginStore(storePath);
  if (store && roots.some((checkout) => isWithin(checkout, store))) {
    fail('PLUGIN_STORE', 'Keep the plug-in store outside the checkout.', location ? { location } : {});
  }
  return store;
}

const untested = (name: string, location?: SourceLocation) => fail('PLUGIN_UNTESTED',
  `The plug-in "${name}" has not passed the conformance tests of its port. Run plugin test ${name}.`, { plugin: name, ...(location && { location }) });

/**
 * The plug-in a port may use under one name: installed on this machine, inside the grant when one
 * applies, and passed by `plugin test` at its current hash. `plugins` is `{ store, roots, pins }`.
 */
export async function selectPlugin<K extends PluginKind>(kind: K, name: string,
  { store: storePath, roots, location, ...options }: Options = {}): Promise<PluginProvider<K>> {
  const store = await machineStore(storePath, roots, location);
  const registry = await pluginRegistry(store ?? storePath, kind, options);
  if (!store || !registry.has(name)) {
    // A repo can ask for a plug-in by name. Only the machine can install one.
    fail('PLUGIN_NOT_INSTALLED', `No ${kind} plug-in named "${name}" is installed on this machine. Review it, then run plugin add.`,
      location ? { location } : {});
  }
  const provider = registry.get(name);
  requirePin(provider.plugin, options.pins);
  if (!await conformancePassed(store, provider.plugin)) untested(name, location);
  return provider;
}

/** Every installed plug-in of one kind that passed `plugin test`, by name. A port that uses them all starts here. */
export async function passedPlugins<K extends PluginKind>(kind: K,
  { store: storePath, roots, location, ...options }: Options = {}): Promise<PluginProvider<K>[]> {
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
export async function hasPlugin(kind: PluginKind, name: string, { store: storePath, roots, location }: Options = {}): Promise<boolean> {
  const store = await machineStore(storePath, roots, location);
  return store !== null && (await listPlugins(store)).some((plugin) => plugin.kind === kind && plugin.name === name);
}
