// A stand-in for kubectl. A test copies this file behind a `#!node` line, with STATE_FILE replaced by the
// path of a JSON file. Each call is appended to `calls` there with its argv, stdin and environment. The file
// also holds the objects of a very small API server, the kubeconfig view, and faults a test can set:
// `hang: <verb>` never answers that verb, and `swapBeforeDelete: true` replaces an object just before its delete.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';

interface Manifest {
  metadata: { name: string | string[]; labels?: Record<string, string>; uid?: string; resourceVersion?: string };
  spec?: { schedulingGates?: object[] };
  status?: object;
}
interface State {
  calls: object[];
  objects: Record<string, Manifest>;
  clusterUid: string;
  nodes: object[];
  config: object;
  hang?: string;
  swapBeforeDelete?: boolean;
}

function isManifest(value: unknown): value is Manifest {
  if (!value || typeof value !== 'object' || !('metadata' in value)) return false;
  const meta = value.metadata;
  if (!meta || typeof meta !== 'object' || !('name' in meta)) return false;
  if ('spec' in value && (!value.spec || typeof value.spec !== 'object' ||
    ('schedulingGates' in value.spec && !Array.isArray(value.spec.schedulingGates)))) return false;
  return (typeof meta.name === 'string' || (Array.isArray(meta.name) && meta.name.every((v: unknown) => typeof v === 'string'))) &&
    (!('uid' in meta) || typeof meta.uid === 'string') &&
    (!('labels' in meta) || (!!meta.labels && typeof meta.labels === 'object' &&
      Object.values(meta.labels).every((v: unknown) => typeof v === 'string')));
}
function isState(value: unknown): value is State {
  return !!value && typeof value === 'object' && 'calls' in value && Array.isArray(value.calls) &&
    'objects' in value && !!value.objects && typeof value.objects === 'object' && Object.values(value.objects).every(isManifest) &&
    'clusterUid' in value && typeof value.clusterUid === 'string' && 'nodes' in value && Array.isArray(value.nodes) &&
    'config' in value && !!value.config && typeof value.config === 'object' &&
    (!('hang' in value) || typeof value.hang === 'string') &&
    (!('swapBeforeDelete' in value) || typeof value.swapBeforeDelete === 'boolean');
}

const file = 'STATE_FILE';
const input: unknown = JSON.parse(readFileSync(file, 'utf8'));
assert.ok(isState(input));
const state = input;
const save = () => writeFileSync(file, JSON.stringify(state));
const argv = process.argv.slice(2);
const flags = argv.filter((arg) => /^--(kubeconfig|context|request-timeout|cache-dir|server)=/.test(arg));
const [verb, ...rest] = argv.slice(flags.length);
assert.ok(verb);
const stdin = process.stdin.isTTY ? '' : readFileSync(0, 'utf8');
state.calls.push({ argv, verb, stdin, env: { ...process.env } });
save();

function reply(value: object | string): void {
  process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
}
function fail(reason: string | undefined, message: string): never {
  process.stderr.write(reason ? `Error from server (${reason}): ${message}\n` : `error: ${message}\n`);
  process.exit(1);
}
const scenario = existsSync(file + '.scenario') ? readFileSync(file + '.scenario', 'utf8') : '';
if (scenario === 'bad-view' && verb === 'config') fail(undefined, 'context absent');
if (scenario === 'bad-json' && verb === 'config') { reply('{'); process.exit(0); }
if (scenario === 'overflow' && verb === 'config') process.stdout.write('x'.repeat(9 * 1024 * 1024));
if (scenario === 'log-error' && verb === 'logs') fail('Forbidden', 'no access');
if (verb === 'replace' && scenario === 'conflict') fail('Conflict', 'concurrent change');
if (verb === 'delete' && scenario === 'gone') fail('NotFound', 'already gone');
if (verb === 'delete' && scenario === 'retained') { reply({}); process.exit(0); }
if (verb === 'get' && scenario === 'offline') fail(undefined, 'offline');
if (verb === 'get' && scenario === 'malformed') { reply({}); process.exit(0); }
if (verb === 'get' && scenario === 'bad-response') { reply('{'); process.exit(0); }
if (verb === 'create' && scenario && rest.some(arg => arg.endsWith('/' + scenario))) fail('Forbidden', 'refused');

const running = (pod: Manifest) => {
  pod.status = { phase: 'Running', containerStatuses: [{ name: 'workload', ready: true, state: { running: {} } }] };
};

function raw(): void {
  const route = rest[rest.indexOf('--raw') + 1];
  assert.ok(route);
  const [path, query = ''] = route.split('?');
  assert.ok(path);
  const body: unknown = stdin ? JSON.parse(stdin) : undefined;
  const selector = new URLSearchParams(decodeURIComponent(query.replace('labelSelector=', '')).replaceAll(',', '&'));
  const matches = (object: Manifest) => [...selector].every(([key, value]) => object.metadata.labels?.[key] === value);
  if (verb === 'get') {
    if (path.includes('/pods/') && scenario === 'bad-gate') {
      return reply({ ...state.objects[path], spec: { schedulingGates: 'invalid' } });
    }
    if (path.includes('/pods/') && scenario.startsWith('vanish-')) {
      const remaining = Number(scenario.slice('vanish-'.length));
      if (remaining === 1) fail('NotFound', 'pod disappeared');
      writeFileSync(file + '.scenario', 'vanish-' + (remaining - 1));
    }
    if (path === '/api/v1/namespaces/kube-system') return reply({ metadata: { name: 'kube-system', uid: state.clusterUid } });
    if (path === '/api/v1/nodes') return reply({ items: state.nodes });
    const all = /^\/api\/v1\/(pods|persistentvolumeclaims)$/.exec(path)?.[1];
    if (all) {
      return reply({ items: Object.entries(state.objects).filter(([key]) => key.includes(`/${all}/`)).map(([, object]) => object)
        .filter(matches) });
    }
    if (path === '/api/v1/namespaces') {
      return reply({ items: Object.entries(state.objects).filter(([key]) => /^\/api\/v1\/namespaces\/[^/]+$/.test(key))
        .map(([, object]) => object).filter(matches) });
    }
    return state.objects[path] ? reply(state.objects[path]) : fail('NotFound', `"${path}" not found`);
  }
  if (verb === 'create') {
    assert.ok(isManifest(body));
    const key = `${path}/${body.metadata.name}`;
    const parent = /^(\/api\/v1\/namespaces\/[^/]+)\//.exec(path)?.[1] ?? /^\/apis\/[^/]+\/v1(\/namespaces\/[^/]+)\//.exec(path)?.[1];
    if (parent && !state.objects[parent.startsWith('/api') ? parent : '/api/v1' + parent]) fail('NotFound', 'namespace not found');
    if (state.objects[key]) fail('AlreadyExists', `"${body.metadata.name}" already exists`);
    state.objects[key] = { ...body, metadata: { ...body.metadata, uid: randomUUID(), resourceVersion: '1' } };
    save();
    return reply(state.objects[key]);
  }
  const current = state.objects[path];
  if (!current) fail('NotFound', `"${path}" not found`);
  if (verb === 'replace') {
    assert.ok(isManifest(body));
    if (body.metadata.uid !== current.metadata.uid) fail('Conflict', 'Precondition failed: UID in precondition');
    state.objects[path] = body;
    if (!body.spec?.schedulingGates?.length) running(body);
    save();
    return reply(body);
  }
  if (verb === 'delete') {
    assert.ok(body && typeof body === 'object' && 'preconditions' in body && body.preconditions &&
      typeof body.preconditions === 'object' && 'uid' in body.preconditions && typeof body.preconditions.uid === 'string');
    if (state.swapBeforeDelete) current.metadata.uid = randomUUID();
    if (body?.preconditions?.uid !== current.metadata.uid) {
      save();
      fail('Conflict', `Precondition failed: UID in precondition: ${body?.preconditions?.uid}, UID in object meta: ${current.metadata.uid}`);
    }
    const inside = path.replace('/api/v1', '') + '/';
    for (const key of Object.keys(state.objects)) {
      if (key === path || key.startsWith(path + '/') || (/^\/api\/v1\/namespaces\/[^/]+$/.test(path) && key.includes(inside))) {
        delete state.objects[key];
      }
    }
    save();
    return reply(current);
  }
  return fail(undefined, 'unknown raw verb');
}

if (state.hang === verb) {
  setInterval(() => {}, 1000);
} else if (verb === 'config') {
  reply(state.config);
} else if (rest.includes('--raw')) {
  raw();
} else if (verb === 'exec') {
  const command = rest.slice(rest.indexOf('--') + 1);
  if (command[0] === 'fixture-missing') fail('NotFound', 'pod gone');
  if (command[0] === 'fixture-failure') fail(undefined, 'transport failure');
  if (command[0] === 'fixture-exit') {
    process.stderr.write('command terminated with exit code 4\n');
    process.exit(4);
  }
  if (command[0] === 'echo') reply(command.slice(1).join(' ') + '\n');
  else if (command[0] !== 'true') {
    process.stderr.write('oops\ncommand terminated with exit code 7\n');
    process.exit(7);
  }
} else if (verb === 'logs') {
  reply('2026-01-01T00:00:00Z lamp lit\n');
} else if (verb === 'port-forward') {
  const local = rest.at(-1)?.split(':')[0];
  const address = rest[rest.indexOf('--address') + 1];
  assert.ok(local && address === '127.0.0.1');
  createServer((socket) => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok'))
    .listen(Number(local), address);
} else {
  fail(undefined, `unknown command "${verb}"`);
}
