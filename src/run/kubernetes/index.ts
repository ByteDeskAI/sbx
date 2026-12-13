import type { Expected } from '../providers.js';
import type { Cluster, Kubernetes, Observation } from './contracts.ts';
import type { Kind, Marks, Reference } from './intents.ts';
import type { Settings, Limits, Pin } from './kubectl.ts';
import { field, list, text } from './wire.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { RunError } from '../errors.ts';
import { distribution, imageOnNodes, missingImage } from './images.ts';
import { openKubectl, serverReason, unexpected } from './kubectl.ts';
import {
  checkIntent, collection, containerName, defaultPrefix, formatId, kubernetesEngineOptions, marksAnnotation, parseId, planIntent,
  prefixPattern, startGate,
} from './manifests.ts';

export { kubernetesEngineOptions };

/**
 * What an opened Kubernetes runtime can do. It has no `publish`: the cluster never publishes a port.
 * `forward` means sbx opens each endpoint itself, as a port-forward process on 127.0.0.1 that it owns.
 * `scoped-volumes` means a volume belongs to one run network, and its request names that network.
 */
export const kubernetesCapabilities = Object.freeze([
  'containers', 'networks', 'volumes', 'scoped-volumes', 'images', 'forward', 'exec', 'state', 'logs', 'find',
]);

export const kubernetesSettings = Object.freeze({
  type: 'object', additionalProperties: false, required: ['context'],
  properties: {
    context: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.@/-]{0,252}$' },
    kubectl: { type: 'string', pattern: '^/[^\\u0000]*$' },
    kubeconfig: { type: 'string', pattern: '^/[^\\u0000]*$' },
    namespacePrefix: { type: 'string', pattern: prefixPattern },
  },
});

const mismatch = (message = 'Kubernetes ownership changed before mutation.') => new RunError('OWNERSHIP_MISMATCH', message);
const isMap = (value: unknown): value is object => typeof value === 'object' && value !== null && !Array.isArray(value);
const startWithin = 120_000;
const observeAge = 1_000;
const imageWithin = 15_000;
// Waiting reasons that will not clear on their own.
const stuck = ['ErrImageNeverPull', 'InvalidImageName', 'CreateContainerConfigError', 'CreateContainerError', 'RunContainerError'];

// The marks an object carries: the labels its annotation lists, as they are now.
function marksOf(metadata: unknown): Marks {
  const annotation = text(field(metadata, 'annotations', marksAnnotation));
  if (!annotation) return {};
  let listed: unknown;
  try {
    listed = JSON.parse(annotation);
  } catch {
    return {};
  }
  if (!isMap(listed)) return {};
  const marks: [string, string][] = [];
  for (const key of Object.keys(listed)) {
    const value = field(metadata, 'labels', key);
    if (typeof value === 'string') marks.push([key, value]);
  }
  return Object.fromEntries(marks);
}

function reference(kind: Kind, object: unknown): Reference {
  const metadata = field(object, 'metadata');
  const name = text(field(metadata, 'name'));
  const namespace = kind === 'network' ? name : text(field(metadata, 'namespace'));
  const uid = text(field(metadata, 'uid'));
  if (!name || !namespace || !uid) throw unexpected();
  return parseId(kind, formatId(kind, { name, namespace, uid }));
}

function observed(kind: Kind, object: unknown): Observation {
  const metadata = field(object, 'metadata');
  const summary = { id: formatId(kind, reference(kind, object)), labels: marksOf(metadata) };
  if (kind !== 'container') return summary;
  const container = list(field(object, 'status', 'containerStatuses')).find((item) => field(item, 'name') === containerName);
  const phase = text(field(object, 'status', 'phase'));
  const running = phase === 'Running' && Boolean(field(container, 'state', 'running')) && !field(metadata, 'deletionTimestamp');
  const gated = Boolean(list(field(object, 'spec', 'schedulingGates')).length);
  const spec = field(object, 'spec', 'containers', '0');
  const exitCode = field(container, 'state', 'terminated', 'exitCode') ?? 0;
  if (typeof exitCode !== 'number') throw unexpected();
  return {
    ...summary, running, active: !gated && ['Pending', 'Running', 'Unknown'].includes(phase ?? ''),
    gated, phase, waiting: text(field(container, 'state', 'waiting', 'reason')), image: text(field(spec, 'image')),
    exitCode, ready: field(spec, 'readinessProbe') ? Boolean(field(container, 'ready')) : undefined,
  };
}

function items(reply: unknown): unknown[] {
  const result = field(reply, 'items');
  if (!Array.isArray(result)) throw unexpected();
  return result;
}

/**
 * The Kubernetes runtime, for a cluster on this machine. Every call goes through the pinned kubectl of
 * one provider instance. `pin` is the kubectl path and SHA-256 that the grant or the journal recorded.
 * `limits` shortens the waits, for tests: `callMs` for one call and `goneMs` for a removal.
 */
export function kubernetesBackend(options: Settings = {}, pin?: Pin, limits: Limits = {}): Kubernetes {
  const kubectl = openKubectl(options, pin, limits);
  const goneWithin = limits.goneMs ?? 90_000;
  const prefix = options.namespacePrefix ?? defaultPrefix;
  const recent = new Map<string, { at: number; object: object | null }>();
  let identity: string | undefined;
  let cluster: Promise<Cluster> | undefined;

  const pathOf = (kind: Kind, { namespace, name }: Reference) => collection(kind, kind === 'network' ? undefined : namespace) + '/' + name;

  // The object with this exact UID, or null. Another object under the same name is not this one.
  // Each read starts kubectl once. Supervision polls several times a second, so a read that only
  // observes may reuse an answer up to `maxAge` old. A read before a change is always new.
  async function read(kind: Kind, id: string, maxAge = 0): Promise<object | null> {
    const ref = parseId(kind, id);
    const path = pathOf(kind, ref);
    const kept = recent.get(path);
    let object = kept && Date.now() - kept.at < maxAge ? kept.object : undefined;
    if (object === undefined) {
      const at = Date.now();
      const reply = await kubectl.get(path);
      if (reply !== null && (!isMap(reply) || !isMap(field(reply, 'metadata')))) throw unexpected();
      object = reply;
      recent.set(path, { at, object });
    }
    return object === null || field(object, 'metadata', 'uid') !== ref.uid ? null : object;
  }

  async function inspect(kind: Kind, id: string, maxAge = observeAge) {
    const object = await read(kind, id, maxAge);
    return object && observed(kind, object);
  }

  async function confirm(kind: Kind, id: string, expected: Expected, maxAge = 0) {
    const actual = await inspect(kind, id, maxAge);
    if (actual === null) return null;
    if (actual.id !== expected?.id || expected.stamp !== undefined || !isMap(expected.labels) ||
        !Object.entries(expected.labels).every(([key, value]) => actual.labels[key] === value)) throw mismatch();
    return actual;
  }

  // A namespace and what it holds are created only while that namespace still has the recorded UID.
  async function requireNamespace(network: string) {
    if (!await read('network', network)) {
      throw Object.assign(new RunError('OWNERSHIP_MISMATCH', 'The namespace of the run network is gone or was replaced.'), { refused: true });
    }
  }

  async function nodes() {
    const list = await kubectl.get('/api/v1/nodes');
    return items(list);
  }

  async function describe() {
    cluster ??= (async () => {
      const { server } = await kubectl.local();
      return {
        server, context: options.context, distribution: distribution(await nodes()),
        // Declared, not measured: sbx writes the policy and cannot see whether the network plug-in enforces it.
        networkPolicy: 'written for every run; enforced only by a network plug-in that supports NetworkPolicy',
      };
    })().catch((error) => {
      cluster = undefined;
      throw error;
    });
    return cluster;
  }

  // Deletes one object only while it has the recorded UID. The API server checks the UID itself, so no
  // object that took the name in between can be removed. Then waits until the object is gone.
  async function removeExact(kind: Kind, id: string, grace?: number) {
    const ref = parseId(kind, id);
    const body = {
      apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid: ref.uid }, propagationPolicy: 'Background',
      ...(grace !== undefined && { gracePeriodSeconds: grace }),
    };
    recent.clear();
    try {
      if (await kubectl.delete(pathOf(kind, ref), body) === null) return;
    } catch (error) {
      if (field(error, 'reason') === 'Conflict') throw mismatch('Another object now has the recorded name. Nothing was removed.');
      throw error;
    }
    const deadline = Date.now() + goneWithin;
    recent.clear();
    while (await read(kind, id) !== null) {
      if (Date.now() >= deadline) throw new RunError('ENGINE_TIMEOUT', `The ${kind} was not gone within ${goneWithin} ms.`);
      await delay(250);
    }
  }

  return {
    type: 'kubernetes',
    close() {},
    describe,
    /** The kubectl this runtime pinned, for the journal. */
    pin: () => kubectl.pin(),
    // The cluster itself, not its address alone: the UID of `kube-system` is made once, when the cluster is.
    async identify() {
      if (identity !== undefined) return identity;
      const { server } = await kubectl.local();
      const system = await kubectl.get('/api/v1/namespaces/kube-system');
      const id = field(system, 'metadata', 'uid');
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw unexpected();
      identity = `kubernetes:${options.context}/${id}@${server}`;
      return identity;
    },
    async image(reference) {
      const deadline = Date.now() + imageWithin;
      while (true) {
        const found = imageOnNodes(await nodes(), reference);
        if (found) return { id: found, volumes: [] };
        if (Date.now() >= deadline) throw missingImage(reference, (await describe()).distribution);
        await delay(1_000);
      }
    },
    // What `create` would send for each request. Nothing reaches the cluster here.
    plan: async (requests) => requests.map((request) => planIntent(request, prefix)),
    async create(intent) {
      checkIntent(intent, prefix);
      const { kind } = intent;
      recent.clear();
      if (kind === 'network') {
        const made = await kubectl.post(collection('network'), intent.namespace);
        const ref = reference(kind, made);
        // The namespace exists now, so a failure from here on is not a refusal.
        try {
          await kubectl.post(`/apis/networking.k8s.io/v1/namespaces/${ref.name}/networkpolicies`, intent.policy);
        } catch (error) {
          throw new RunError(text(field(error, 'code')) ?? 'ENGINE_OPERATION', 'The namespace was created without its network policy.');
        }
        return { id: formatId('network', ref) };
      }
      await requireNamespace(intent.network);
      if (kind === 'volume') {
        const made = await kubectl.post(collection('volume', intent.claim.metadata.namespace), intent.claim);
        return { id: formatId(kind, reference(kind, made)) };
      }
      const { pod, container, services, claims } = intent;
      for (const claim of claims) {
        if (await read('volume', claim)) continue;
        throw Object.assign(new RunError('OWNERSHIP_MISMATCH', 'A run volume is gone or was replaced.'), { refused: true });
      }
      // An alias is shared by every workload that carries it, so its service may already be there.
      for (const service of services) {
        await kubectl.post(`/api/v1/namespaces/${pod.metadata.namespace}/services`, service).catch((error) => {
          if (field(error, 'reason') !== 'AlreadyExists') throw error;
        });
      }
      const made = await kubectl.post(collection('container', pod.metadata.namespace),
        { ...pod, spec: { ...pod.spec, containers: [container] } });
      return { id: formatId('container', reference('container', made)) };
    },
    inspect: (kind, id) => inspect(kind, id),
    // The label selector narrows the list. Each result is checked again here, mark by mark.
    async find(kind, labels) {
      const marks = Object.entries(labels ?? {});
      if (!['network', 'volume', 'container'].includes(kind) || !marks.length ||
          !marks.every(([key, value]) => /^[A-Za-z0-9_.-]+$/.test(key) && /^[A-Za-z0-9_.-]*$/.test(value))) throw unexpected();
      const selector = encodeURIComponent(marks.map(([key, value]) => `${key}=${value}`).join(','));
      const list = await kubectl.get(`${collection(kind)}?labelSelector=${selector}`);
      return items(list).map((object) => observed(kind, object))
        .filter((item) => marks.every(([key, value]) => item.labels[key] === value))
        .map(({ id, labels: found }) => ({ id, labels: found }));
    },
    // Removes the scheduling gate, then waits until the pod runs or has ended. Publishes nothing.
    async start(id, expected) {
      if (!await confirm('container', id, expected)) throw mismatch('The recorded pod disappeared.');
      recent.clear();
      for (let attempt = 0; ; attempt++) {
        const pod = await read('container', id);
        if (!pod) throw mismatch('The recorded pod disappeared.');
        const spec = field(pod, 'spec');
        const scheduling = field(spec, 'schedulingGates');
        if (scheduling == null) break;
        if (!isMap(spec) || !Array.isArray(scheduling)) throw unexpected();
        if (!scheduling.length) break;
        // Preserve UID and resourceVersion so only the exact, unchanged pod is updated.
        const rest = { ...pod };
        Reflect.deleteProperty(rest, 'status');
        const gates = list(scheduling).filter((gate) => field(gate, 'name') !== startGate);
        const ungated = { ...rest, spec: { ...spec, schedulingGates: gates } };
        try {
          await kubectl.put(pathOf('container', parseId('container', id)), ungated);
          break;
        } catch (error) {
          if (field(error, 'reason') !== 'Conflict' || attempt >= 3) throw error;
        }
      }
      const deadline = Date.now() + startWithin;
      while (true) {
        const actual = await confirm('container', id, expected);
        if (!actual) throw mismatch('The recorded pod disappeared.');
        if (actual.running || ['Succeeded', 'Failed'].includes(actual.phase ?? '')) return [];
        if (actual.waiting === 'ErrImageNeverPull') throw missingImage(actual.image ?? 'unknown', (await describe()).distribution);
        if (actual.waiting && stuck.includes(actual.waiting)) {
          throw new RunError('ENGINE_OPERATION', `The cluster could not start the workload: ${actual.waiting}.`);
        }
        if (Date.now() >= deadline) throw new RunError('ENGINE_TIMEOUT', `The workload did not start within ${startWithin} ms.`);
        await delay(250);
      }
    },
    async state(id, expected) {
      const actual = await confirm('container', id, expected, observeAge);
      if (!actual) return null;
      if (actual.running === undefined || actual.exitCode === undefined) throw unexpected();
      const health = actual.ready === undefined ? undefined : actual.ready ? 'healthy' : actual.running ? 'starting' : 'unhealthy';
      return { running: actual.running, exitCode: actual.exitCode, health };
    },
    // A pod's name holds its object token, so the name is not reused. The UID is confirmed first all the same.
    async exec(id, expected, argv, { timeoutMs = 10_000, signal } = {}) {
      const attempt = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
      const pod = await confirm('container', id, expected);
      if (!pod?.running) throw mismatch('The recorded pod is no longer running.');
      attempt.throwIfAborted();
      const { namespace, name } = parseId('container', id);
      const args = ['exec', '-n', namespace, '-c', containerName, 'pod/' + name, '--', ...argv];
      const { code, stdout, stderr } = await kubectl.call(args, { signal: attempt, timeoutMs: timeoutMs + 5_000 });
      if (code === 0) return { stdout, stderr, code };
      const exit = /(?:^|\n)command terminated with exit code (\d+)\n?$/.exec(stderr);
      if (!exit) {
        throw serverReason(stderr) === 'NotFound' ? mismatch('The recorded pod is no longer running.')
          : new RunError('ENGINE_OPERATION', 'The cluster refused to run the command in the recorded pod.');
      }
      return { stdout, stderr: stderr.slice(0, exit.index + (exit[0].startsWith('\n') ? 1 : 0)), code: Number(exit[1]) };
    },
    async logs(id, expected) {
      if (!await confirm('container', id, expected, observeAge)) return '';
      const { namespace, name } = parseId('container', id);
      const { code, stdout } = await kubectl.call(['logs', '-n', namespace, '-c', containerName, 'pod/' + name, '--tail=60',
        '--timestamps'], { timeoutMs: 5_000 });
      return code === 0 ? stdout : '';
    },
    /**
     * The command that forwards 127.0.0.1:`port` to a port of the recorded pod. sbx starts it as its own
     * child, so the listener belongs to the run. The address is fixed here and no caller can widen it.
     */
    async forward(id, expected, { target, port }) {
      const pod = await confirm('container', id, expected);
      if (!pod?.running) throw mismatch('The recorded pod is no longer running.');
      const valid = (value: number) => Number.isInteger(value) && value >= 1 && value <= 65535;
      if (!valid(target) || !valid(port)) {
        throw new RunError('ENGINE_REQUEST', 'A forward needs a loopback port and a workload port.');
      }
      const { namespace, name } = parseId('container', id);
      return kubectl.command(['port-forward', '-n', namespace, '--address', '127.0.0.1', 'pod/' + name, `${port}:${target}`]);
    },
    async remove(kind, id, expected) {
      if (!await confirm(kind, id, expected)) return;
      await removeExact(kind, id, kind === 'container' ? 3 : undefined);
    },
  };
}
