import type { HealthRequest, ResourceRequest, WorkloadRequest } from '../providers.js';
import type { Intent, Kind, Marks, Policy, Probe, Reference, Resources, Tuning, Workload } from './intents.ts';
import { isDeepStrictEqual } from 'node:util';
import { Ajv } from 'ajv';
import { RunError } from '../errors.ts';

// Kubernetes' words live in this folder. The core asks for neutral resources. This module turns one
// request into an intent: the exact manifests that `create` will send. It reaches nothing.
//
// | Request  | Objects                                                                    |
// | network  | One namespace, with a NetworkPolicy that allows only traffic inside it     |
// | volume   | One PersistentVolumeClaim in that namespace                                |
// | workload | One bare Pod, and one headless Service for each of its network aliases     |

export const objectName = /^workbench-run-[a-f0-9-]{36}-[a-f0-9-]{36}$/;
const uid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const ids = {
  network: new RegExp(`^ns/(${label})/(${uid})$`),
  volume: new RegExp(`^pvc/(${label})/(v-${uid})/(${uid})$`),
  container: new RegExp(`^pod/(${label})/(w-${uid})/(${uid})$`),
};
const prefixes = { network: 'ns', volume: 'pvc', container: 'pod' };
export const imageName = /^[a-z0-9][A-Za-z0-9._\/:@-]{0,254}$/;
const alias = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const markKey = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/;
const markValue = /^(?:[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?)?$/;
const loopback = '127.0.0.1';

export const marksAnnotation = 'io.sandbox/marks';
export const nameAnnotation = 'io.sandbox/name';
export const startGate = 'io.sandbox/start';
export const containerName = 'workload';
const aliasLabel = (name: string) => 'io.sandbox.alias/' + name;
const managed = { 'app.kubernetes.io/managed-by': 'sbx' };
export const defaultPrefix = 'sbx-';
export const prefixPattern = '^[a-z](?:[a-z0-9-]{0,18})-$';

const cpu = { type: 'string', pattern: '^(?:[1-9][0-9]{0,4}m|[1-9][0-9]{0,2}(?:\\.[0-9]{1,3})?|0\\.[0-9]{1,3})$' };
const memory = { type: 'string', pattern: '^[1-9][0-9]{0,6}(?:Ki|Mi|Gi|k|M|G)$' };
const amounts = { type: 'object', additionalProperties: false, properties: { cpu, memory } };

/**
 * `engineOptions.kubernetes` for one workload. An allow-list: CPU and memory, as a request and a limit.
 * `resources: {cpu, memory}` sets both to the same amount. It holds no way to name a privilege, a host
 * namespace, a capability, a host path or port, a node, a service account, a runtime class or a label.
 */
export const kubernetesEngineOptions = Object.freeze({
  type: 'object', additionalProperties: false,
  properties: {
    resources: { type: 'object', additionalProperties: false, properties: { cpu, memory, requests: amounts, limits: amounts } },
  },
});

const validOptions = new Ajv({ allErrors: true, ownProperties: true, strict: true, strictTypes: false })
  .compile<Tuning>(kubernetesEngineOptions);

function refuse(message: string): never { throw new RunError('ENGINE_REQUEST', message); }
const mismatch = () => new RunError('OWNERSHIP_MISMATCH', 'Kubernetes requires an exact recorded object ID.');
const isMap = (value: unknown): value is object => typeof value === 'object' && value !== null && !Array.isArray(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string' && !item.includes('\0'));
const only = (value: unknown, keys: string[]): value is object => isMap(value) && Object.keys(value).every((key) => keys.includes(key));

const portNumber = (value: number) => Number.isInteger(value) && value >= 1 && value <= 65535;
const token = (name: string) => name.slice(-36);

/** Reads an exact ID: the object's kind, namespace, name and UID. Anything else opens nothing. */
export function parseId(kind: Kind, id: string): Reference {
  const [, namespace, name, objectUid] = (Object.hasOwn(ids, kind) && typeof id === 'string' && ids[kind].exec(id)) || [];
  if (!namespace || !name) throw mismatch();
  if (kind === 'network') return { namespace, name: namespace, uid: name };
  if (!objectUid) throw mismatch();
  return { namespace, name, uid: objectUid };
}

export const formatId = (kind: Kind, { namespace, name, uid: objectUid }: Reference): string =>
  [prefixes[kind], namespace, ...(kind === 'network' ? [] : [name]), objectUid].join('/');

/** The API path of a kind's collection, in one namespace or in all of them. */
export function collection(kind: Kind, namespace?: string): string {
  if (kind === 'network') return '/api/v1/namespaces';
  const plural = { volume: 'persistentvolumeclaims', container: 'pods' }[kind];
  return namespace === undefined ? `/api/v1/${plural}` : `/api/v1/namespaces/${namespace}/${plural}`;
}

// Marks are labels, so a selector finds them. The annotation keeps the list of which labels are marks.
function metadata(name: string, marks: Marks, extra: Marks = {}) {
  if (!isMap(marks) || !Object.entries(marks).every(([key, value]) => markKey.test(key) && typeof value === 'string' &&
      markValue.test(value))) refuse('Kubernetes keeps ownership marks as labels. Each must fit a label name and value.');
  return {
    labels: { ...managed, ...extra, ...marks },
    annotations: { [marksAnnotation]: JSON.stringify(marks), [nameAnnotation]: name },
  };
}

// Traffic stays inside the namespace. DNS is allowed out, so aliases resolve. A cluster enforces this
// only when its network plug-in supports NetworkPolicy.
const policy = (namespace: string): Policy => ({
  apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'sbx-private', namespace, labels: managed },
  spec: {
    podSelector: {}, policyTypes: ['Ingress', 'Egress'],
    ingress: [{ from: [{ podSelector: {} }] }],
    egress: [
      { to: [{ podSelector: {} }] },
      {
        to: [{
          namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } },
          podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } },
        }],
        ports: [{ protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 53 }],
      },
    ],
  },
});

// Headless, so the alias resolves to the pod itself and every port answers, as on a bridge network.
const service = (namespace: string, name: string): Workload['services'][number] => ({
  apiVersion: 'v1', kind: 'Service', metadata: { name, namespace, labels: managed },
  spec: { clusterIP: 'None', publishNotReadyAddresses: true, selector: { [aliasLabel(name)]: '1' } },
});

const podSecurity = { seccompProfile: { type: 'RuntimeDefault' } };
// Official database images start as root, take ownership of their data directory and then switch user.
// These five capabilities are what that needs. All are within the `baseline` Pod Security level.
export const keptCapabilities = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'];
const containerSecurity = {
  allowPrivilegeEscalation: false, privileged: false, capabilities: { drop: ['ALL'], add: keptCapabilities },
};
// The pod exists but is not scheduled until `start` removes the gate.
const fixedSpec = {
  restartPolicy: 'Never', automountServiceAccountToken: false, enableServiceLinks: false, terminationGracePeriodSeconds: 3,
  schedulingGates: [{ name: startGate }], securityContext: podSecurity,
};

const seconds = (nanoseconds: number) => Math.min(Math.max(Math.ceil(nanoseconds / 1e9), 1), 3600);

function probe(health?: HealthRequest): Probe | undefined {
  if (health === undefined) return undefined;
  const { argv, interval, timeout, startPeriod, startInterval, retries } = health;
  if (!only(health, ['argv', 'interval', 'timeout', 'startPeriod', 'startInterval', 'retries']) || !strings(argv) || !argv.length ||
      ![interval, timeout, startPeriod, startInterval, retries].every((value) => value === undefined ||
        (Number.isSafeInteger(value) && value >= 0))) {
    refuse('Kubernetes runs a health command given as an argv list, with times in nanoseconds.');
  }
  // A readiness probe only. A liveness probe would kill the workload, which no other engine does.
  return {
    exec: { command: argv }, ...(interval !== undefined && { periodSeconds: seconds(interval) }),
    ...(timeout !== undefined && { timeoutSeconds: seconds(timeout) }),
    ...(retries !== undefined && { failureThreshold: Math.min(Math.max(retries, 1), 100) }),
  };
}

function resources(options: unknown = {}): Resources | undefined {
  if (!validOptions(options)) {
    const issue = validOptions.errors?.[0];
    if (!issue) throw new RunError('ENGINE_OPTIONS', 'Invalid Kubernetes engine options.');
    const { instancePath, keyword, params } = issue;
    const field = [instancePath.slice(1), keyword === 'additionalProperties' ? params['additionalProperty'] : undefined]
      .filter(Boolean).join('/');
    throw new RunError('ENGINE_OPTIONS', `Kubernetes does not accept the engine option "${field}".`);
  }
  if (!options.resources) return undefined;
  const { cpu: cpuBoth, memory: memoryBoth, requests = {}, limits = {} } = options.resources;
  const both = { ...(cpuBoth !== undefined && { cpu: cpuBoth }), ...(memoryBoth !== undefined && { memory: memoryBoth }) };
  const set = Object.entries({ requests: { ...both, ...requests }, limits: { ...both, ...limits } })
    .filter(([, values]) => Object.keys(values).length);
  return set.length ? Object.fromEntries(set) : undefined;
}

const workloadFields = ['kind', 'name', 'marks', 'image', 'argv', 'entrypoint', 'env', 'network', 'mounts', 'endpoints',
  'health', 'engineOptions'];

function workload(request: WorkloadRequest): Workload {
  const { name, marks, image, argv, entrypoint, env = {}, network, mounts = [], endpoints = [], health } = request;
  // The launcher names `mount` in every request and leaves it undefined for an engine without that capability.
  if (request.mount !== undefined) refuse('Kubernetes never mounts a host path into a pod.');
  if (!Object.entries(request).every(([key, value]) => value === undefined || workloadFields.includes(key))) refuse('Kubernetes was asked for a workload field it does not know.');
  if (!imageName.test(image ?? '')) refuse('Kubernetes runs a workload from the exact reference of an image on the nodes.');
  if (!only(network, ['id', 'aliases']) || !ids.network.test(network.id ?? '') || !strings(network.aliases ?? [])) {
    refuse('Kubernetes puts a workload in the namespace of the run network, named by exact ID, and in no other.');
  }
  const { namespace } = parseId('network', network.id);
  const aliases = [...new Set(network.aliases ?? [])];
  if (!aliases.every((name) => alias.test(name))) {
    refuse('Kubernetes reaches a workload by DNS labels. Use lowercase letters, digits and hyphens in its name and aliases.');
  }
  if (![argv, entrypoint].every((list) => list === undefined || strings(list)) || !isMap(env) ||
      !Object.entries(env).every(([key, value]) => /^[^=\0]+$/.test(key) && typeof value === 'string')) {
    refuse('Kubernetes needs the command as argv lists and the environment as a map of strings.');
  }
  if (!Array.isArray(mounts) || !mounts.every((mount) => only(mount, ['volume', 'target', 'readOnly', 'noCopy']) &&
      ids.volume.test(mount.volume ?? '') && parseId('volume', mount.volume).namespace === namespace &&
      typeof mount.target === 'string' && mount.target.startsWith('/'))) {
    refuse('Kubernetes mounts only run volumes of the same run network, named by exact ID. A host path is refused.');
  }
  if (!Array.isArray(endpoints) || !endpoints.every((endpoint) => only(endpoint, ['target', 'protocol', 'host', 'port']) &&
      portNumber(endpoint.target) && endpoint.protocol === 'tcp' && endpoint.host === loopback &&
      (endpoint.port === 'auto' || portNumber(endpoint.port)))) {
    refuse('Kubernetes forwards a TCP endpoint to 127.0.0.1 only.');
  }
  if (new Set(endpoints.map(({ target }) => target)).size !== endpoints.length) {
    refuse('Kubernetes forwards each workload port once.');
  }
  const claims = [...new Set(mounts.map(({ volume }) => volume))];
  const readinessProbe = probe(health);
  const allocation = resources(request.engineOptions);
  return {
    engine: 'kubernetes', kind: 'workload', name, network: network.id, claims,
    pod: {
      apiVersion: 'v1', kind: 'Pod',
      metadata: {
        name: 'w-' + token(name), namespace,
        ...metadata(name, marks, Object.fromEntries(aliases.map((name) => [aliasLabel(name), '1']))),
      },
      spec: {
        ...structuredClone(fixedSpec),
        volumes: claims.map((volume, index) => ({
          name: 'v' + index, persistentVolumeClaim: { claimName: parseId('volume', volume).name },
        })),
      },
    },
    container: {
      name: containerName, image, imagePullPolicy: 'Never',
      ...(entrypoint !== undefined && { command: entrypoint }), ...(argv !== undefined && { args: argv }),
      env: Object.entries(env).map(([key, value]) => ({ name: key, value })),
      // Declared only. An endpoint is reached through a port-forward that sbx opens on 127.0.0.1.
      ports: endpoints.map(({ target }) => ({ containerPort: target, protocol: 'TCP' })),
      volumeMounts: mounts.map(({ volume, target, readOnly }) => ({
        name: 'v' + claims.indexOf(volume), mountPath: target, readOnly: readOnly ?? false,
      })),
      ...(readinessProbe && { readinessProbe }), ...(allocation && { resources: allocation }),
      securityContext: structuredClone(containerSecurity),
    },
    services: aliases.map((name) => service(namespace, name)),
    // Run values. The journal keeps a digest of each in place of the value.
    sealed: ['container.command', 'container.args', 'container.env', 'container.readinessProbe'],
  };
}

/** Turns one neutral resource request into the Kubernetes intent for it. `prefix` starts the namespace name. */
export function planIntent(request: ResourceRequest, prefix = defaultPrefix): Intent {
  if (!isMap(request) || !['network', 'volume', 'workload'].includes(request.kind)) {
    refuse('Kubernetes creates a network, a volume or a workload.');
  }
  const { kind, name, marks } = request;
  if (!objectName.test(name ?? '')) refuse('Kubernetes needs the exact run-scoped name of the object.');
  if (kind === 'workload') return workload(request);
  if (kind === 'network') {
    if (!only(request, ['kind', 'name', 'marks'])) refuse('Kubernetes was asked for a network field it does not know.');
    const namespace = prefix + token(name);
    const labels = { 'pod-security.kubernetes.io/enforce': 'baseline' };
    return {
      engine: 'kubernetes', kind, name,
      namespace: { apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace, ...metadata(name, marks, labels) } },
      policy: policy(namespace),
    };
  }
  // A claim lives in a namespace, so a volume request names the run network it belongs to.
  if (!only(request, ['kind', 'name', 'marks', 'network']) || !only(request.network, ['id']) ||
      !ids.network.test(request.network.id ?? '')) {
    refuse('Kubernetes keeps a volume in the namespace of the run network. The request names that network by exact ID.');
  }
  const { namespace } = parseId('network', request.network.id);
  return {
    engine: 'kubernetes', kind, name, network: request.network.id,
    claim: {
      apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: 'v-' + token(name), namespace, ...metadata(name, marks) },
      spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } } },
    },
  };
}

const sameKeys = (value: unknown, keys: string[]) => only(value, keys) && Object.keys(value).length === keys.length;

function marksOf(object: { metadata: { annotations: Marks } }): Marks | undefined {
  try {
    const marks: unknown = JSON.parse(object?.metadata?.annotations?.[marksAnnotation] ?? 'null');
    if (!isMap(marks)) return undefined;
    const entries: [string, string][] = [];
    for (const key of Object.keys(marks)) {
      const value: unknown = Reflect.get(marks, key);
      if (typeof value !== 'string') return undefined;
      entries.push([key, value]);
    }
    return Object.fromEntries(entries);
  } catch {
    return undefined;
  }
}

// A workload intent cannot be planned again from itself, so its safety rules are checked field by field.
// Any field off these lists is refused: that is what keeps host access and privilege out of a pod.
function safeWorkload({ name, network, claims, pod, container, services }: Workload) {
  if (!ids.network.test(network ?? '') || !Array.isArray(claims) || !claims.every((id) => ids.volume.test(id ?? ''))) return false;
  const { namespace } = parseId('network', network);
  const { spec, metadata: meta } = pod ?? {};
  const marks = marksOf(pod);
  const aliases = Array.isArray(services) ? services.map((item) => item?.metadata?.name) : undefined;
  return sameKeys(pod, ['apiVersion', 'kind', 'metadata', 'spec']) && pod.apiVersion === 'v1' && pod.kind === 'Pod' &&
    marks !== undefined && aliases !== undefined && aliases.every((item) => alias.test(item ?? '')) &&
    isDeepStrictEqual(meta, { name: 'w-' + token(name), namespace,
      ...metadata(name, marks, Object.fromEntries(aliases.map((item) => [aliasLabel(item), '1']))) }) &&
    isDeepStrictEqual(services, aliases.map((item) => service(namespace, item))) &&
    sameKeys(spec, [...Object.keys(fixedSpec), 'volumes']) &&
    isDeepStrictEqual({ ...spec, volumes: undefined }, { ...fixedSpec, volumes: undefined }) &&
    isDeepStrictEqual(spec.volumes, claims.map((id, index) => ({
      name: 'v' + index, persistentVolumeClaim: { claimName: parseId('volume', id).name },
    }))) && claims.every((id) => parseId('volume', id).namespace === namespace) &&
    only(container, ['name', 'image', 'imagePullPolicy', 'command', 'args', 'env', 'ports', 'volumeMounts', 'readinessProbe',
      'resources', 'securityContext']) &&
    container.name === containerName && imageName.test(container.image ?? '') && container.imagePullPolicy === 'Never' &&
    isDeepStrictEqual(container.securityContext, containerSecurity) &&
    [container.command, container.args].every((list) => list === undefined || strings(list)) &&
    Array.isArray(container.env) && container.env.every((item) => sameKeys(item, ['name', 'value']) &&
      typeof item.name === 'string' && typeof item.value === 'string') &&
    Array.isArray(container.ports) && container.ports.every((item) => sameKeys(item, ['containerPort', 'protocol']) &&
      portNumber(item.containerPort) && item.protocol === 'TCP') &&
    Array.isArray(container.volumeMounts) && container.volumeMounts.every((item) =>
      sameKeys(item, ['name', 'mountPath', 'readOnly']) && /^v\d+$/.test(item.name) && Number(item.name.slice(1)) < claims.length &&
      typeof item.mountPath === 'string' && item.mountPath.startsWith('/') && typeof item.readOnly === 'boolean') &&
    (container.readinessProbe === undefined || (only(container.readinessProbe,
      ['exec', 'periodSeconds', 'timeoutSeconds', 'failureThreshold']) && sameKeys(container.readinessProbe.exec, ['command']) &&
      strings(container.readinessProbe.exec.command))) &&
    (container.resources === undefined || (only(container.resources, ['requests', 'limits']) &&
      validOptions({ resources: container.resources })));
}

/**
 * Confirms that an intent is one `planIntent` could have made, before anything is sent. A network or
 * volume intent must equal the plan of its own name and marks. A workload intent must keep every
 * safety rule: one namespace, run volumes only, the fixed security settings and no field off the list.
 */
export function checkIntent(intent: Intent, prefix = defaultPrefix): Intent {
  if (!intent) throw Object.assign(new RunError('ENGINE_REQUEST', 'Kubernetes creates only what its own plan describes.'), { refused: true });
  const { engine, kind, name } = intent;
  const known = engine === 'kubernetes' && ['network', 'volume', 'workload'].includes(kind) && objectName.test(name ?? '');
  let safe = false;
  try {
    if (known && kind === 'workload') {
      safe = only(intent, ['engine', 'kind', 'name', 'network', 'claims', 'pod', 'container', 'services', 'sealed']) &&
        safeWorkload(intent);
    } else if (known && kind !== 'workload') {
      const marks = marksOf(kind === 'network' ? intent.namespace : intent.claim);
      if (marks) {
        const request: ResourceRequest = kind === 'volume'
          ? { kind, name, marks, network: { id: intent.network } } : { kind, name, marks };
        safe = isDeepStrictEqual(intent, planIntent(request, prefix));
      }
    }
  } catch (error) {
    if (!(error instanceof RunError)) throw error;
  }
  if (!safe) throw Object.assign(new RunError('ENGINE_REQUEST', 'Kubernetes creates only what its own plan describes.'), { refused: true });
  return intent;
}
