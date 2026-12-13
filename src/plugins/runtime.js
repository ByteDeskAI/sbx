import { isDeepStrictEqual } from 'node:util';
import { checkRunners } from '../checks/index.ts';
import { DiscoveryError } from '../errors.ts';
import { createRegistry } from '../providers/registry.ts';
import { httpAssertion } from '../run/checks.ts';
import { RunError } from '../run/errors.ts';
import { evidenceSources } from '../run/ownership.js';
import { runtimeProviders } from '../run/providers.js';
import { checkRunner } from './check-runner.ts';
import { readManifest } from './manifest.ts';
import { machineStore, pluginRegistry, selectPlugin } from './provider.ts';
import { conformancePassed } from './store.ts';

// How a plug-in failure reads as an engine failure. A plug-in that hangs, exits or cannot start
// is an engine that cannot be reached. Any other code, such as PLUGIN_CHANGED, is kept.
const engineCodes = {
  PLUGIN_TIMEOUT: 'ENGINE_UNAVAILABLE', PLUGIN_EXITED: 'ENGINE_UNAVAILABLE', PLUGIN_START: 'ENGINE_UNAVAILABLE',
  PLUGIN_ABORTED: 'ENGINE_UNAVAILABLE', PLUGIN_ERROR: 'ENGINE_OPERATION', PLUGIN_RESPONSE: 'ENGINE_RESPONSE',
  PLUGIN_PROTOCOL: 'ENGINE_RESPONSE', PLUGIN_LIMIT: 'ENGINE_RESPONSE',
};
const loopback = '127.0.0.1';
const journalKinds = { network: 'network', volume: 'volume', workload: 'container' };
const carries = (labels, marks) => Object.entries(marks).every(([key, value]) => labels?.[key] === value);

/**
 * An opened container runtime backed by a runtime plug-in. The plug-in translates requests and
 * makes the engine calls. Every decision stays here and in the supervisor:
 * - the supervisor journals the intent before `create`, and records the exact ID and marks;
 * - a request with engine options or a wider publication is refused before the plug-in sees it;
 * - an intent that is not for the requested object, or was not planned here, is refused;
 * - an object or a lookup result that lacks the exact marks is refused;
 * - `start`, `state`, `exec`, `logs` and `remove` confirm `expected` against a new `inspect`;
 * - a publication on any address but 127.0.0.1 is refused;
 * - the identity must name this plug-in, and a dead plug-in is an unreachable engine. The next
 *   call starts it again, so cleanup is still attempted.
 */
export function openPluginRuntime(provider, capabilities, engine = {}) {
  const name = provider.type;
  const failed = (code, message, details) =>
    new RunError(code, `The runtime plug-in "${name}" ${message}`, { plugin: name, ...details });
  const mismatch = () => new RunError('OWNERSHIP_MISMATCH', 'The exact ID or the ownership marks differ.');
  const planned = new Map();
  let opening;

  async function drop() {
    const dead = opening;
    opening = undefined;
    await (await dead?.catch(() => undefined))?.close();
  }

  async function ask(method, params, options) {
    try {
      const session = await (opening ??= provider.open());
      return await session[method]({ engine, ...params }, options);
    } catch (error) {
      // An explicit refusal leaves the plug-in running. After anything else it is started again.
      if (error.code !== 'PLUGIN_ERROR') await drop();
      if (!(error instanceof DiscoveryError) || !Object.hasOwn(engineCodes, error.code)) throw error;
      throw new RunError(engineCodes[error.code], error.message, { plugin: name, pluginCode: error.code });
    }
  }

  async function inspect(kind, id) {
    const { object } = await ask('inspect', { kind, id });
    if (object && object.id !== id) throw failed('ENGINE_RESPONSE', 'answered inspect with another object.');
    return object;
  }

  async function confirm(kind, id, expected) {
    const live = await inspect(kind, id);
    if (!live) return null;
    const same = expected?.id === id && live.stamp === expected.stamp && carries(live.labels, expected.labels ?? {});
    if (!same) throw mismatch();
    return live;
  }

  return {
    type: name,
    capabilities: () => [...capabilities],
    async identify() {
      const { identity } = await ask('identify', {});
      if (!identity.startsWith(name + ':')) throw failed('ENGINE_RESPONSE', 'did not name its own engine identity.');
      return identity;
    },
    image: (reference) => ask('image', { reference }),
    // The plug-in turns neutral requests into intents in its own terms. An intent is opaque here, apart
    // from the three fields the journal reads. The rules a request must keep are checked before it is sent.
    async plan(requests) {
      for (const { engineOptions, endpoints = [] } of requests) {
        if (engineOptions !== undefined && Object.keys(engineOptions).length) {
          throw failed('ENGINE_OPTIONS', 'takes no engine options.', { refused: true });
        }
        if (endpoints.some(({ host }) => host !== loopback)) {
          throw failed('ENGINE_REQUEST', `may publish an endpoint on ${loopback} only.`, { refused: true });
        }
      }
      const { intents } = await ask('plan', { requests: requests.map(({ engineOptions, ...request }) => request) });
      const exact = intents.length === requests.length && intents.every((intent, index) =>
        intent.engine === name && intent.kind === requests[index].kind && intent.name === requests[index].name);
      // Nothing exists yet, and nothing is journaled.
      if (!exact) throw failed('ENGINE_OPERATION', 'did not plan exactly the requested objects.', { refused: true });
      for (const [index, intent] of intents.entries()) {
        planned.set(intent.name, { intent, kind: journalKinds[intent.kind], marks: { ...requests[index].marks } });
      }
      return intents;
    },
    // Only an intent this runtime planned is created, and only unchanged. The object must then carry
    // exactly the marks the core asked for.
    async create(intent) {
      const known = planned.get(intent?.name);
      if (!known || !isDeepStrictEqual(JSON.parse(JSON.stringify(intent)), known.intent)) {
        throw failed('ENGINE_OPERATION', 'was asked to create an object it did not plan.', { refused: true });
      }
      const { id, stamp } = await ask('create', { intent: known.intent });
      const live = await inspect(known.kind, id);
      if (!live || live.stamp !== stamp || !isDeepStrictEqual(live.labels, known.marks)) throw mismatch();
      return { id, ...(stamp !== undefined && { stamp }) };
    },
    inspect,
    async find(kind, marks) {
      if (!Object.keys(marks ?? {}).length) throw failed('ENGINE_RESPONSE', 'cannot look up an object without marks.');
      const { objects } = await ask('find', { kind, marks });
      if (!objects.every(({ labels }) => carries(labels, marks))) {
        throw failed('ENGINE_RESPONSE', 'answered a lookup with an object that lacks the ownership marks.');
      }
      return objects;
    },
    async start(id, expected) {
      if (!await confirm('container', id, expected)) throw mismatch();
      const { ports } = await ask('start', { id });
      if (ports.some(({ host }) => host !== loopback)) {
        throw failed('ENGINE_PUBLICATION', `published a port on an address other than ${loopback}.`);
      }
      return ports;
    },
    async state(id, expected) {
      return await confirm('container', id, expected) && ask('state', { id });
    },
    async exec(id, expected, argv, { timeoutMs = 10_000, signal } = {}) {
      if (!(await confirm('container', id, expected))?.running) throw mismatch();
      signal?.throwIfAborted();
      const stopped = Promise.withResolvers();
      const stop = () => stopped.reject(signal.reason);
      signal?.addEventListener('abort', stop, { once: true });
      try {
        // The plug-in is given the same deadline. The call itself waits a little longer for its answer.
        return await Promise.race([ask('exec', { id, argv, timeoutMs }, { timeoutMs: timeoutMs + 2_000 }), stopped.promise]);
      } catch (error) {
        if (signal?.aborted) await drop();
        throw error;
      } finally {
        signal?.removeEventListener('abort', stop);
      }
    },
    async logs(id, expected) {
      return await confirm('container', id, expected) ? (await ask('logs', { id })).text : '';
    },
    async remove(kind, id, expected) {
      if (await confirm(kind, id, expected)) await ask('remove', { kind, id });
    },
    close: () => { drop().catch(() => {}); },
  };
}

const untested = (name) => () => {
  throw Object.assign(new DiscoveryError('PLUGIN_UNTESTED',
    `The plug-in "${name}" has not passed the conformance tests of its port. Run plugin test ${name}.`), { plugin: name });
};

// Built-in types first. A plug-in cannot take the name of one.
async function withPlugins(port, builtin, kind, { store: storePath, roots, ...options } = {}, describe, methods = ['open']) {
  const registry = createRegistry(port, methods);
  for (const type of builtin.types()) registry.register(builtin.get(type));
  const store = await machineStore(storePath, roots);
  if (!store) return registry;
  const plugins = await pluginRegistry(store, kind, options);
  for (const name of plugins.types().filter((type) => !registry.has(type))) {
    const provider = plugins.get(name);
    const passed = await conformancePassed(store, provider.plugin);
    registry.register({
      ...await describe(provider), plugin: provider.plugin, ...(!passed && { untested: true, open: untested(name) }),
    });
  }
  return registry;
}

/**
 * The runtime registry for one plug-in store: the built-in types, then each installed runtime
 * plug-in under its own name. One that has not passed `plugin test` is listed and cannot be opened.
 */
export function runtimeRegistry(plugins) {
  return withPlugins('runtime', runtimeProviders, 'runtime', plugins, async (provider) => {
    const { name, version, directory } = provider.installed;
    const { capabilities, locations = [] } = await readManifest(directory);
    return {
      type: name, version, workloads: 'container', capabilities, locations,
      settings: {
        type: 'object', additionalProperties: false,
        properties: Object.fromEntries(locations.map((key) => [key, { type: 'string', pattern: '^/[^\\u0000]*$' }])),
      },
      open: (options) => openPluginRuntime(provider, capabilities, options),
    };
  });
}

/** The evidence registry for one plug-in store: the platform sources, then each installed evidence plug-in. */
export function evidenceRegistry(plugins) {
  const builtin = createRegistry('evidence', ['open']);
  for (const type of evidenceSources.types()) builtin.register({ ...evidenceSources.get(type), open: () => evidenceSources.get(type) });
  return withPlugins('evidence', builtin, 'evidence', plugins, async (provider) => {
    const { pluginEvidence } = await import('./evidence.ts');
    return { type: provider.type, version: provider.plugin.version, open: () => pluginEvidence(provider) };
  });
}

/**
 * The check runner registry for one plug-in store: the built-in runners, then each installed check
 * plug-in under its own name. A plug-in runner is the HTTP runner with one more judge: the core makes
 * the request, and the plug-in sees the status and the body. It is selected again for every check, so
 * one outside the grant or without a passed `plugin test` fails the check.
 */
export function checkRegistry(plugins) {
  return withPlugins('check runner', checkRunners, 'check', plugins, (provider) => ({
    type: provider.type, version: provider.plugin.version,
    async run(check, { values, target, signal, run }) {
      const selected = await selectPlugin('check', provider.type, plugins);
      return httpAssertion(check, values, target, signal, run, checkRunner(selected, check.id, signal));
    },
  }), ['run']);
}
