import { createHash } from 'node:crypto';
import { dockerDialect, dockerEngineOptions, intentPlanner, objectName } from './docker-intents.js';
import { apiBackend } from './docker.js';
import { RunError } from './errors.ts';

// Podman serves the Docker API on its own socket, so this provider is the Docker adapter with a
// dialect. Everything Podman does differently is in this file. Each entry was found by running the
// runtime conformance suite against rootless Podman 6.2.

/** The oldest Podman the conformance suite has passed on. */
export const podmanFloor = Object.freeze([6, 2]);

const loopback = '127.0.0.1';
const refuse = (message) => { throw new RunError('ENGINE_REQUEST', message); };
const unsupported = (message) => new RunError('ENGINE_UNSUPPORTED', message);

/**
 * `engineOptions.podman` for one workload. Docker's allow-list without `platform`: Podman's Docker API
 * ignores a platform on create and would run the local image as it is.
 */
const { platform: _platform, ...options } = dockerEngineOptions.properties;
export const podmanEngineOptions = Object.freeze({ ...dockerEngineOptions, properties: options });

// `<run volume>:<target>:<ro|rw>[,nocopy]`. The first field is never a path, so no bind can name a host directory.
const bind = /^([^:]+):(\/[^:]*):(?:ro|rw)(?:,nocopy)?$/;

const intents = intentPlanner({
  ...dockerDialect,
  engine: 'podman', label: 'Podman', engineOptions: podmanEngineOptions,
  // Podman knows none of Docker's bridge options, so a network cannot default a publication to loopback.
  // Every publication names 127.0.0.1 itself, and `published` below reads back what Podman bound.
  networkOptions: Object.freeze({}),
  // Podman ignores a start interval. Checks in the start period run at the normal interval.
  health: ({ StartInterval: _ignored, ...check }) => check,
  // Podman ignores `VolumeOptions.NoCopy` on a mount, and honours `nocopy` on a bind of a named volume.
  mountField: 'Binds',
  mountable: ({ target }) => !target.includes(':') || refuse('Podman cannot mount a volume at a path that holds a colon.'),
  mounts: (list) => ({
    Binds: list.map(({ volume, target, readOnly, noCopy }) =>
      `${volume}:${target}:${readOnly ? 'ro' : 'rw'}${noCopy ? ',nocopy' : ''}`),
  }),
  safeMount: (mount) => typeof mount === 'string' && objectName.test(bind.exec(mount)?.[1] ?? ''),
  // No `mount` capability: every entry of `Binds` is a run volume, and a host directory is always refused.
  treeBind: undefined, mountTarget: undefined,
});

const version = (text) => (/^(\d+)\.(\d+)\./.exec(text ?? '') ?? []).slice(1).map(Number);
const text = (value) => typeof value === 'string' && value.length > 0;

/**
 * Recognises a Podman service and names it. Podman has no daemon ID: its Docker API returns a new
 * random `ID` for every `/info`. The service is the storage it works on, so the identity is a digest
 * of the host name, the rootless mode and the storage paths.
 */
async function identify(get, platform) {
  // A published port lands in the network namespace of the service. Only on Linux is that this machine's loopback.
  if (platform !== 'linux') throw unsupported('The Podman provider runs on Linux, beside the Podman service it uses.');
  const [major, minor] = podmanFloor;
  const floor = unsupported(`Use Podman ${major}.${minor} or newer on Linux, through its own API socket.`);
  const served = await get('/version');
  const engine = Array.isArray(served?.Components) ? served.Components[0] : undefined;
  const [high, low] = version(served?.Version);
  if (engine?.Name !== 'Podman Engine' || engine.Version !== served.Version || served.Os !== 'linux' ||
      !(high > major || (high === major && low >= minor))) throw floor;
  // Only Podman answers here. An engine that merely claims the name above fails.
  const info = await get('/v5.0.0/libpod/info').catch((error) => { throw error.code === 'ENGINE_OPERATION' ? floor : error; });
  const { host, store } = info ?? {};
  const rootless = host?.security?.rootless;
  const paths = [store?.graphRoot, store?.runRoot, store?.volumePath];
  if (info?.version?.Version !== served.Version || host?.os !== 'linux' || host.serviceIsRemote !== false ||
      typeof rootless !== 'boolean' || !text(host.hostname) || !paths.every(text)) throw floor;
  const digest = createHash('sha256').update(JSON.stringify([host.hostname, rootless, ...paths])).digest('hex');
  return `${rootless ? 'rootless' : 'rootful'}:${digest}`;
}

/**
 * Proves that a started workload is published on loopback only. It reads the bindings from the
 * container list and from the container's own network settings, and refuses any other address.
 */
function published(listed, container) {
  const bound = Object.values(container.NetworkSettings?.Ports ?? {}).flatMap((list) => list ?? []);
  const requested = Object.values(container.HostConfig?.PortBindings ?? {}).flatMap((list) => list ?? []);
  const hosts = [...listed.map(({ host }) => host), ...[...bound, ...requested].map((binding) => binding?.HostIp)];
  if (hosts.some((host) => host !== loopback) || bound.length !== listed.length) {
    throw new RunError('ENGINE_PUBLICATION', 'Podman bound a published port to an address other than 127.0.0.1. ' +
      'The workload was stopped.');
  }
}

/** Opens a Podman service on a local Unix socket. `platform` is this machine's, and tests replace it. */
export function podmanBackend(socketPath, { platform = process.platform } = {}) {
  return apiBackend(socketPath, {
    type: 'podman', label: 'Podman', api: '/v1.44', ...intents, published,
    identify: (get) => identify(get, platform),
  });
}
