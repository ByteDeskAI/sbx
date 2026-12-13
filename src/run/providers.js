import Ajv from 'ajv';
import manifest from '../../package.json' with { type: 'json' };
import { DiscoveryError } from '../errors.ts';
import { createRegistry } from '../providers/registry.ts';
import { dockerEngineOptions } from './docker-intents.ts';
import { dockerBackend } from './docker.ts';
import { podmanBackend, podmanEngineOptions } from './podman.ts';
import { kubernetesBackend, kubernetesCapabilities, kubernetesEngineOptions, kubernetesSettings } from './kubernetes/index.ts';
import { processAdapter } from './processes.ts';

/**
 * The runtime port. A runtime provider creates, starts, watches and removes one kind of workload.
 * The supervisor receives an opened provider and never names an engine.
 *
 * Rules every provider keeps:
 * - Return exact IDs and ownership marks. Never act on a name alone.
 * - Publish endpoints on 127.0.0.1 only.
 * - Pin the engine identity, and refuse a different engine during a run.
 * - Refuse privileged mode, host networking and host mounts. The one exception is the `mount` capability: a
 *   single read-only mount of the granted tree directory, which the core sends only when the grant names it.
 * - Take neutral resource requests. No request names an engine's own object, driver or option, except
 *   under `engineOptions`, which the engine checks against its own allow-list.
 * - `plan` reaches nothing. `create` makes exactly what an intent says, or refuses it.
 * - After a crash, `inspect` and `remove` work from the journal alone.
 * - `exec`, `logs`, `state`, `start` and `remove` confirm `expected` against the live object
 *   themselves. The core may call them outside the journal's queue, so the caller's earlier
 *   ownership check is not enough.
 *
 * @typedef {object} Expected What the journal recorded for one object.
 * @property {string} id Exact engine ID.
 * @property {string} [stamp] Creation stamp, where the engine has one.
 * @property {Record<string, string>} labels Ownership marks.
 *
 * What the core asks an engine for. Every request carries the run-scoped `name` of the object and
 * its ownership `marks`, which the engine attaches so that `inspect` and `find` return them as `labels`.
 *
 * @typedef {object} NetworkRequest The private network of one run. Workloads on it reach each other by alias.
 * @property {'network'} kind
 * @property {string} name
 * @property {Record<string, string>} marks
 *
 * @typedef {object} VolumeRequest Storage that lives and dies with the run.
 * @property {'volume'} kind
 * @property {string} name
 * @property {Record<string, string>} marks
 * @property {{id: string}} [network] The exact ID of the run's network. Sent only to an engine that declares
 *   `scoped-volumes`: its volumes live inside that network's boundary.
 *
 * @typedef {object} EndpointRequest A workload port reachable from this machine.
 * @property {number} target The port inside the workload.
 * @property {'tcp' | 'udp'} protocol
 * @property {'127.0.0.1'} host Any other address is refused.
 * @property {'auto' | number} port The loopback port: chosen by the engine, or the one sbx chose.
 *
 * @typedef {object} HealthRequest A command the engine runs inside the workload. Times are in nanoseconds.
 * @property {string[]} argv
 * @property {number} [interval]
 * @property {number} [timeout]
 * @property {number} [startPeriod]
 * @property {number} [startInterval]
 * @property {number} [retries]
 *
 * @typedef {object} WorkloadRequest One workload from a local image.
 * @property {'workload'} kind
 * @property {string} name
 * @property {Record<string, string>} marks
 * @property {string} image The exact ID that `image()` returned.
 * @property {string[]} [argv]
 * @property {string[]} [entrypoint]
 * @property {Record<string, string>} [env]
 * @property {{id: string, aliases: string[]}} network The exact ID of the run's network, and this workload's names on it.
 * @property {Array<{volume: string, target: string, readOnly?: boolean, noCopy?: boolean}>} [mounts] Run volumes by exact ID.
 * @property {{source: string, target: string}} [mount] With the `mount` capability: the granted directory of the
 *   tree, by its real absolute path, mounted read-only at `target`. The command starts in `target`.
 * @property {EndpointRequest[]} [endpoints]
 * @property {HealthRequest} [health]
 * @property {object} [engineOptions] The plan's `engineOptions.<type>` for this engine. Checked by the engine's own schema.
 *
 * @typedef {NetworkRequest | VolumeRequest | WorkloadRequest} ResourceRequest
 *
 * @typedef {object} Intent What an engine will create for one request, in the engine's own terms. It is
 *   plain JSON data. The same request gives the same intent. The journal stores it before `create` runs.
 * @property {string} engine The provider type.
 * @property {'network' | 'volume' | 'workload'} kind
 * @property {string} name
 * @property {string[]} [sealed] Dotted paths in the intent that hold run values, such as the environment.
 *   The journal keeps a SHA-256 digest of each in place of the value.
 *
 * @typedef {object} ContainerRuntime Opened by a provider whose `workloads` is 'container'.
 * @property {string} type
 * @property {() => string[]} capabilities Items from `runtimeCapabilities`.
 * @property {() => Promise<string>} identify Engine identity as `<type>:<id>`, pinned in the journal.
 * @property {(reference: string) => Promise<{id: string, volumes: string[]}>} image
 * @property {(requests: ResourceRequest[]) => Promise<Intent[]>} plan One intent for each request, in order.
 *   It creates nothing, and refuses a request it cannot keep safely.
 * @property {(intent: Intent) => Promise<{id: string, stamp?: string}>} create Creates exactly the intent.
 *   An error with `refused: true` means nothing was created.
 * @property {(kind: string, id: string) => Promise<object | null>} inspect `null` when absent.
 * @property {(id: string, expected: Expected) => Promise<object[]>} start Returns loopback publications.
 * @property {(id: string, expected: Expected) => Promise<{running: boolean, exitCode: number, health?: string}>} state
 * @property {(id: string, expected: Expected, argv: string[], options?: object) => Promise<{stdout: string, stderr: string, code: number}>} exec
 * @property {(id: string, expected: Expected) => Promise<string>} logs
 * @property {(kind: string, id: string, expected: Expected) => Promise<void>} remove
 * @property {(id: string, expected: Expected, endpoint: {target: number, port: number}) =>
 *   Promise<{executable: string, args: string[], env: object}>} [forward] With the `forward` capability, in place of
 *   `publish`: the command that forwards 127.0.0.1:`port` to a TCP port of the workload. The engine publishes
 *   nothing. sbx picks the port and starts the command as its own process, so the run owns the listener.
 * @property {(kind: string, marks: object) => Promise<Array<{id: string, stamp?: string, labels: object}>>} [find]
 *   With the `find` capability: every object of one kind that carries all of these ownership marks. The
 *   core calls it only to settle a journaled create whose reply was lost, and checks each result itself.
 * @property {() => void} close
 *
 * @typedef {object} ProcessRuntime Opened by a provider whose `workloads` is 'native'.
 * @property {string} type
 * @property {() => string[]} capabilities
 * @property {Function} start
 * @property {Function} inspect
 * @property {Function} stop
 * @property {Function} forget
 *
 * @typedef {object} RuntimeProvider
 * @property {string} type
 * @property {string} [version] Recorded in the grant and the journal. A built-in type has the package version.
 * @property {'container' | 'native'} workloads
 * @property {string[]} capabilities What an opened runtime of this type can do.
 * @property {object} [settings] JSON Schema for the options of an instance of this type. No options when absent.
 * @property {string[]} [locations] Options that say where the engine is. Only machine or private settings set them.
 *   Each must name something on this machine. A value that reads as a remote address is refused.
 * @property {string[]} [executables] Options that name a program the provider starts. The grant and the run journal
 *   pin each by path and SHA-256, and `open` receives the pins as `{executables}`.
 * @property {object} [engineOptions] JSON Schema for a workload's `engineOptions.<type>` in the overlay. It is an
 *   allow-list: it must not hold a way to weaken a rule above. A type without one takes no engine options.
 * @property {(settings?: object, pins?: {executables?: object}) => ContainerRuntime | ProcessRuntime} open
 */

export const runtimeCapabilities = Object.freeze([
  'processes', 'containers', 'networks', 'volumes', 'scoped-volumes', 'images', 'publish', 'forward', 'exec', 'state', 'logs',
  'find', 'mount', 'persistent-volumes',
]);

/** Methods an opened runtime must have, by the kind of workload it runs. */
export const runtimeMethods = Object.freeze({
  container: Object.freeze(['identify', 'plan', 'create', 'inspect', 'remove']),
  native: Object.freeze(['start', 'inspect', 'stop', 'forget']),
});

/** @type {import('../providers/registry.ts').Registry<RuntimeProvider>} */
export const runtimeProviders = createRegistry('runtime', ['open']);

/** The version of every built-in provider type. */
export const builtinVersion = manifest.version;

const engineCapabilities = ['containers', 'networks', 'volumes', 'images', 'publish', 'exec', 'state', 'logs', 'find'];
// Docker alone mounts a tree directory. Podman sends its volumes as named binds, so its request check
// cannot tell them from a host path the same way. It does not declare `mount` until it has a check of its own.
const dockerCapabilities = [...engineCapabilities, 'mount', 'persistent-volumes'];
// Where the engine's API socket is. It is a location: only machine or private settings may set it.
const socketSettings = {
  type: 'object', additionalProperties: false,
  properties: { socket: { type: 'string', pattern: '^/[^\\u0000]*$' } },
};

runtimeProviders.register({
  type: 'docker', version: builtinVersion, workloads: 'container', capabilities: dockerCapabilities,
  settings: socketSettings,
  locations: ['socket'],
  engineOptions: dockerEngineOptions,
  open: ({ socket } = {}) => ({ type: 'docker', capabilities: () => [...dockerCapabilities], ...dockerBackend(socket) }),
});

// Podman serves the Docker API, so it is the Docker adapter with its own identity, options and proof of
// loopback publication. It has no default socket: a rootless service has one for each user.
runtimeProviders.register({
  type: 'podman', version: builtinVersion, workloads: 'container', capabilities: engineCapabilities,
  settings: socketSettings,
  locations: ['socket'],
  engineOptions: podmanEngineOptions,
  open: ({ socket } = {}) => ({ type: 'podman', capabilities: () => [...engineCapabilities], ...podmanBackend(socket) }),
});

runtimeProviders.register({
  type: 'kubernetes', version: builtinVersion, workloads: 'container', capabilities: [...kubernetesCapabilities],
  settings: kubernetesSettings,
  locations: ['context', 'kubectl', 'kubeconfig'],
  executables: ['kubectl'],
  engineOptions: kubernetesEngineOptions,
  open: (settings, { executables } = {}) => ({
    type: 'kubernetes', capabilities: () => [...kubernetesCapabilities], ...kubernetesBackend(settings, executables?.kubectl),
  }),
});

runtimeProviders.register({
  type: 'native', version: builtinVersion, workloads: 'native', capabilities: ['processes'],
  open: () => ({ type: 'native', capabilities: () => ['processes'], ...processAdapter() }),
});

const optionSchemas = new WeakMap();
const ajv = new Ajv({ allErrors: true, ownProperties: true, strict: true, strictRequired: false, strictTypes: false });

/** Checks a workload's `engineOptions.<type>` against the schema that provider type owns. Null when they fit. */
export function engineOptionErrors(provider, options) {
  if (!optionSchemas.has(provider)) {
    optionSchemas.set(provider, ajv.compile(provider.engineOptions ?? { type: 'object', additionalProperties: false }));
  }
  const check = optionSchemas.get(provider);
  return check(options) ? null : check.errors;
}

// An instance is located when it says where its engine is. A type that needs no location, such
// as native, is always located.
export function isLocated(provider, options) {
  const keys = provider.locations ?? [];
  return !keys.length || keys.some((key) => options[key] !== undefined);
}

// A scheme or a host and port. A plain path or a context name has no colon.
const remote = (value) => typeof value === 'string' && !/^(\/|unix:)/.test(value) && value.includes(':');

/**
 * Local engines only. A location that reads as a remote address, such as `tcp://` or `ssh://`, is
 * refused with `PROVIDER_REMOTE`. No setting allows one.
 */
export function requireLocal(provider, options, at) {
  const key = (provider.locations ?? []).find((name) => remote(options?.[name]));
  if (key === undefined) return;
  throw new DiscoveryError('PROVIDER_REMOTE', `The ${provider.type} provider reaches only an engine on this machine. ` +
    `Its "${key}" names a remote address.`, at?.(key));
}

/** Opens the provider a run recorded, from the journal alone. An instance with no location opens nothing. */
export function reopenProvider({ type, options = {}, executables }, registry = runtimeProviders) {
  const provider = registry.get(type);
  requireLocal(provider, options);
  if (!isLocated(provider, options)) return undefined;
  return executables ? provider.open(options, { executables }) : provider.open(options);
}

// Test engines may not list capabilities. Then a method's presence stands for it.
const methodFor = { exec: 'exec', state: 'state', logs: 'logs', images: 'image', find: 'find', forward: 'forward' };

export function supports(engine, capability) {
  if (!engine) return false;
  if (typeof engine.capabilities === 'function') return engine.capabilities().includes(capability);
  // Mounting a host directory is never assumed. An engine has it only by saying so.
  if (capability === 'mount' || capability === 'persistent-volumes') return false;
  const method = methodFor[capability];
  return method ? typeof engine[method] === 'function' : capability !== 'scoped-volumes';
}

/** What a compiled plan asks of its container engine, with the first workload that needs each item. */
export function requiredCapabilities(plan) {
  const needs = new Map();
  const need = (capability, workload) => { if (!needs.has(capability)) needs.set(capability, workload); };
  const containers = plan.capabilities?.containers ?? [];
  // A forwarder carries TCP only. Any other endpoint needs an engine that publishes.
  const direct = containers.find(({ ports }) => ports?.some(({ protocol }) => (protocol ?? 'tcp') !== 'tcp'));
  for (const { id, ports, storage, mount } of containers) {
    need('containers', id);
    need('networks', id);
    need('images', id);
    if (ports?.length) need('publish', direct?.id ?? id);
    if (storage?.length) need('volumes', id);
    if (storage?.some(({ lifetime }) => lifetime === 'persistent')) need('persistent-volumes', id);
    if (mount) need('mount', id);
  }
  for (const { id, probe } of plan.capabilities?.probes ?? []) {
    if (containers.some((container) => container.id === id) && !probe?.disabled) need('state', id);
  }
  for (const job of plan.capabilities?.jobs ?? []) if (job.seed) need('exec', job.id);
  return [...needs].map(([capability, workload]) => ({
    capability, workload, ...(capability === 'publish' && !direct && { alternatives: ['forward'] }),
  }));
}

/** Whether `has` covers one need, by the capability itself or by one that stands in for it. */
export const meets = ({ capability, alternatives = [] }, has) => [capability, ...alternatives].some(has);

export function missingCapabilities(plan, engine) {
  return requiredCapabilities(plan).filter((need) => !meets(need, (capability) => supports(engine, capability)));
}
