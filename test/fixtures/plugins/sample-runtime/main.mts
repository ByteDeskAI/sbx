// A container runtime that keeps its objects in one JSON file, so that it answers the same from
// every process. Arguments: a fault name for the tests, then the path of the state file.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [mode = 'ok', file = '/nonexistent/sample-runtime.json'] = process.argv.slice(2);
type Id = number | string;
type Reply = { id: Id; result: object } | { id: Id; error: { code: number; message: string } };
const send = (msg: Reply) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
type Marks = Record<string, string>;
interface Endpoint { target: number; protocol: string }
interface Port extends Endpoint { host: string; port: number }
interface Intent {
  kind: string; name: string; marks: Marks; network?: { id: string };
  mounts?: { volume: string }[]; endpoints?: Endpoint[];
}
interface Stored {
  kind: string; name: string; labels: Marks; id: string; endpoints: Endpoint[] | undefined;
  running?: boolean; ports?: Port[];
}
interface State { objects: Record<string, Stored>; port: number }
function fields(value: unknown): value is object {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function strings(value: unknown): value is Marks {
  return fields(value) && Object.values(value).every((item: unknown) => typeof item === 'string');
}
function endpoint(value: unknown): value is Endpoint {
  return fields(value) && 'target' in value && typeof value.target === 'number' &&
    'protocol' in value && typeof value.protocol === 'string';
}
function list<T>(value: unknown, check: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(check);
}
function intentData(value: unknown): value is Intent {
  return fields(value) && 'name' in value && typeof value.name === 'string' &&
    'kind' in value && typeof value.kind === 'string' && 'marks' in value && strings(value.marks) &&
    (!('network' in value) || (fields(value.network) && 'id' in value.network && typeof value.network.id === 'string')) &&
    (!('mounts' in value) || list(value.mounts, (item): item is { volume: string } =>
      fields(item) && 'volume' in item && typeof item.volume === 'string')) &&
    (!('endpoints' in value) || list(value.endpoints, endpoint));
}
function stored(value: unknown): value is Stored {
  return fields(value) && 'name' in value && typeof value.name === 'string' &&
    'kind' in value && typeof value.kind === 'string' && 'labels' in value && strings(value.labels) &&
    'id' in value && typeof value.id === 'string' && (!('running' in value) || typeof value.running === 'boolean') &&
    (!('endpoints' in value) || list(value.endpoints, endpoint)) &&
    (!('ports' in value) || list(value.ports, (item): item is Port => endpoint(item) && 'host' in item &&
      typeof item.host === 'string' && 'port' in item && typeof item.port === 'number'));
}
function validState(value: unknown): value is State {
  return fields(value) && 'port' in value && typeof value.port === 'number' && 'objects' in value &&
    fields(value.objects) && Object.values(value.objects).every(stored);
}
function load(): State {
  if (!existsSync(file)) return { objects: {}, port: 20_000 };
  const state: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!validState(state)) throw new Error('Invalid runtime fixture state');
  return state;
}
function identifier(params: unknown): string {
  if (!fields(params) || !('id' in params) || typeof params.id !== 'string') throw new Error('Missing id');
  return params.id;
}
const save = (state: State) => writeFileSync(file, JSON.stringify(state));
const carries = (labels: Marks, marks: Marks) => Object.entries(marks).every(([key, value]) => labels[key] === value);
function refuse(message: string): never { throw new Error(message); }

const methods: Record<string, (params: unknown) => object | undefined> = {
  identify: () => ({ identity: mode === 'anonymous' ? 'another-engine:one' : 'sample-runtime:engine-one' }),
  image(params) {
    if (!fields(params) || !('reference' in params) || typeof params.reference !== 'string') refuse('Missing reference');
    const { reference } = params;
    return { id: 'sha256:' + createHash('sha256').update(reference).digest('hex'), volumes: [] };
  },
  // The intent is the request itself, as data. Run values are listed so the journal keeps digests.
  plan(params) {
    if (!fields(params) || !('requests' in params) || !list(params.requests, intentData)) refuse('Invalid requests');
    const { requests } = params;
    return {
      intents: requests.map((request) => ({
        engine: 'sample-runtime', ...request, ...(mode === 'replan' && { name: request.name + '-other' }),
        sealed: ['argv', 'entrypoint', 'env', 'health'],
      })),
    };
  },
  create(params) {
    if (!fields(params) || !('intent' in params) || !intentData(params.intent)) refuse('Invalid intent');
    const { kind, name, marks, network, mounts, endpoints } = params.intent;
    if (mode === 'hang') return undefined;
    if (mode === 'die') process.exit(7);
    const state = load();
    if (kind === 'workload') {
      // A workload joins only objects named by exact ID. That rules out host networking and host paths.
      if (!network) refuse('Missing network');
      const joined: [string, string][] = [['network', network.id], ...(mounts ?? []).map<[string, string]>(({ volume }) => ['volume', volume])];
      if (joined.some(([wanted, id]) => state.objects[id]?.kind !== wanted)) refuse('A workload joins only objects named by exact ID.');
    }
    const id = randomBytes(32).toString('hex');
    const labels = mode === 'foreign' ? { owner: 'someone-else' } : marks;
    state.objects[id] = { kind: kind === 'workload' ? 'container' : kind, id, name, labels, endpoints };
    save(state);
    return { id };
  },
  inspect(params) {
    const id = identifier(params);
    if (!fields(params) || !('kind' in params)) refuse('Missing kind');
    const { kind } = params;
    const item = load().objects[id];
    if (!item || item.kind !== kind) return { object: null };
    const { labels, running = false } = item;
    return { object: { id, labels, ...(kind === 'container' && { running, active: running }) } };
  },
  find(params) {
    if (!fields(params) || !('kind' in params) || !('marks' in params) || !strings(params.marks)) refuse('Missing marks');
    const { kind, marks } = params;
    const all = Object.values(load().objects).filter((item) => item.kind === kind);
    return { objects: all.filter(({ labels }) => mode === 'unmarked-find' || carries(labels, marks)).map(({ id, labels }) => ({ id, labels })) };
  },
  start(params) {
    const id = identifier(params);
    const state = load();
    const item = state.objects[id];
    if (!item) refuse('Missing container');
    if (!item.running) {
      const host = mode === 'wildcard' ? '0.0.0.0' : '127.0.0.1';
      item.ports = (item.endpoints ?? []).map(({ target, protocol }) => ({ target, protocol, host, port: state.port++ }));
      item.running = true;
      save(state);
    }
    return { ports: item.ports };
  },
  state: params => ({ running: Boolean(load().objects[identifier(params)]?.running), exitCode: 0 }),
  exec(params) {
    if (!fields(params) || !('argv' in params) || !list(params.argv, (part): part is string => typeof part === 'string')) refuse('Missing argv');
    const [command, ...rest] = params.argv;
    if (command === 'echo') return { stdout: rest.join(' ') + '\n', stderr: '', code: 0 };
    return { stdout: '', stderr: '', code: command === 'true' ? 0 : 127 };
  },
  logs: () => ({ text: '' }),
  remove(params) {
    const id = identifier(params);
    const state = load();
    delete state.objects[id];
    save(state);
    return {};
  },
};

createInterface({ input: process.stdin }).on('line', (line: string) => {
  const request: unknown = JSON.parse(line);
  if (!request || typeof request !== 'object' || !('method' in request) || typeof request.method !== 'string') return;
  const { method } = request;
  if (method === 'shutdown') return process.exit(0);
  if (!('id' in request) || (typeof request.id !== 'number' && typeof request.id !== 'string')) return;
  const { id } = request;
  const params = 'params' in request ? request.params : undefined;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, name: 'sample-runtime', methods: Object.keys(methods) } });
  const handler = methods[method];
  if (!Object.hasOwn(methods, method) || !handler) return send({ id, error: { code: -32601, message: 'Unknown method' } });
  try {
    const result = handler(params);
    return result === undefined ? undefined : send({ id, result });
  } catch (error) {
    return send({ id, error: { code: -32000, message: error instanceof Error ? error.message : 'Invalid request' } });
  }
});
