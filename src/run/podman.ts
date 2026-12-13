import { createHash } from 'node:crypto';
import { dockerDialect, dockerEngineOptions, intentPlanner, objectName } from './docker-intents.ts';
import type { DockerApi, Publication, ReadEngine } from './docker-contracts.ts';
import { apiBackend, field } from './docker.ts';
import { RunError } from './errors.ts';

// Podman serves the Docker API on its own socket, so this provider is the Docker adapter with a
// dialect. Everything Podman does differently is in this file. Each entry was found by running the
// runtime conformance suite against rootless Podman 6.2.

/** The oldest Podman the conformance suite has passed on. */
export const podmanFloor = Object.freeze<[number, number]>([6, 2]);

const loopback = '127.0.0.1';
const refuse = (message: string): never => { throw new RunError('ENGINE_REQUEST', message); };
const unsupported = (message: string): RunError => new RunError('ENGINE_UNSUPPORTED', message);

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

const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * Recognises a Podman service and names it. Podman has no daemon ID: its Docker API returns a new
 * random `ID` for every `/info`. The service is the storage it works on, so the identity is a digest
 * of the host name, the rootless mode and the storage paths.
 */
async function identify(get: ReadEngine, platform: string): Promise<string> {
  // A published port lands in the network namespace of the service. Only on Linux is that this machine's loopback.
  if (platform !== 'linux') throw unsupported('The Podman provider runs on Linux, beside the Podman service it uses.');
  const [major, minor] = podmanFloor;
  const floor = unsupported(`Use Podman ${major}.${minor} or newer on Linux, through its own API socket.`);
  const served = await get('/version');
  const components = field(served, 'Components');
  const engine: unknown = Array.isArray(components) ? components[0] : undefined;
  const version = field(served, 'Version');
  if (!text(version) || field(engine, 'Name') !== 'Podman Engine' || field(engine, 'Version') !== version ||
      field(served, 'Os') !== 'linux') throw floor;
  const parts = /^(\d+)\.(\d+)\./.exec(version);
  const high = Number(parts?.[1]);
  const low = Number(parts?.[2]);
  if (!(high > major || (high === major && low >= minor))) throw floor;
  // Only Podman answers here. An engine that merely claims the name above fails.
  const info = await get('/v5.0.0/libpod/info').catch((error: unknown) => {
    throw field(error, 'code') === 'ENGINE_OPERATION' ? floor : error;
  });
  const host = field(info, 'host');
  const store = field(info, 'store');
  const hostname = field(host, 'hostname');
  const rootless = field(field(host, 'security'), 'rootless');
  const paths = ['graphRoot', 'runRoot', 'volumePath'].map((key) => field(store, key));
  if (field(field(info, 'version'), 'Version') !== version || field(host, 'os') !== 'linux' ||
      field(host, 'serviceIsRemote') !== false || typeof rootless !== 'boolean' || !text(hostname) ||
      !paths.every(text)) throw floor;
  const digest = createHash('sha256').update(JSON.stringify([hostname, rootless, ...paths])).digest('hex');
  return `${rootless ? 'rootless' : 'rootful'}:${digest}`;
}

/**
 * Proves that a started workload is published on loopback only. It reads the bindings from the
 * container list and from the container's own network settings, and refuses any other address.
 */
function published(listed: Publication[], container: unknown): void {
  function hosts(bindings: unknown): unknown[] {
    if (bindings == null) return [];
    if (typeof bindings !== 'object' || Array.isArray(bindings)) return [undefined];
    return Object.keys(bindings).flatMap((key) => {
      const list = field(bindings, key);
      if (list == null) return [];
      return Array.isArray(list) ? list.map((item: unknown) => field(item, 'HostIp')) : [undefined];
    });
  }
  const bound = hosts(field(field(container, 'NetworkSettings'), 'Ports'));
  const requested = hosts(field(field(container, 'HostConfig'), 'PortBindings'));
  const addresses = [...listed.map(({ host }) => host), ...bound, ...requested];
  if (addresses.some((host) => host !== loopback) || bound.length !== listed.length) {
    throw new RunError('ENGINE_PUBLICATION', 'Podman bound a published port to an address other than 127.0.0.1. ' +
      'The workload was stopped.');
  }
}

interface PodmanOptions { platform?: string }

/** Opens a Podman service on a local Unix socket. `platform` is this machine's, and tests replace it. */
export function podmanBackend(socketPath: string, { platform = process.platform }: PodmanOptions = {}): DockerApi {
  return apiBackend(socketPath, {
    type: 'podman', label: 'Podman', api: '/v1.44', ...intents, published,
    identify: (get) => identify(get, platform),
  });
}
