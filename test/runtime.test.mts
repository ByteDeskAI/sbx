import type { TestContext } from 'node:test';
import type { ChildProcess } from 'node:child_process';
import type { IncomingMessage } from 'node:http';
import type { Runtime } from '../src/run/stages/contracts.ts';
import type { HttpCheck } from '../src/checks/contracts.ts';
import type { Data } from '../src/compose/yaml.ts';
import { field, json, listField, present, textField } from './json.mts';
type Ready = Parameters<NonNullable<Runtime['onReady']>>[0];
type Fixture = Awaited<ReturnType<typeof fixture>>;
interface Session { child: ChildProcess; closed: Promise<unknown> }
function numberField(data: Data, ...keys: (string | number)[]): number {
  const value = field(data, ...keys);
  assert.ok(typeof value === 'number');
  return value;
}
function address(data: Data, collection: 'listeners' | 'endpoints') {
  return { origin: textField(data, collection, 0, 'origin'), port: numberField(data, collection, 0, 'port'),
    target: textField(data, collection, 0, collection === 'listeners' ? 'id' : 'workload') };
}
function snapshot(data: Data) {
  return {
    data, get id() { return textField(data, 'id'); },
    get status() { return textField(data, 'status'); },
    get reason() { return field(data, 'evidence', 'reason'); },
    get endpoint() { return address(data, 'endpoints'); },
    get listener() { return address(data, 'listeners'); },
    get buildGeneration() { return numberField(data, 'buildGeneration'); },
    get generation() { return textField(data, 'generation'); },
    get lampGeneration() { return textField(data, 'workloads', 'lamp', 'generation'); },
  };
}
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const reference = (key: string) => '$' + '{' + key + '}';
const manifest = (data: object) => ({ apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' }, ...data });
const native = (script: string, extra: object = {}) => ({ run: 'native', workload: {}, argv: [process.execPath, script], ...extra });
const web = (extra: object = {}) => native('serve.cjs', {
  endpoint: { port: 'auto' },
  argv: [process.execPath, 'serve.cjs', reference('services.lamp.hostPort')],
  probe: { kind: 'http', url: reference('services.lamp.origin') + '/ready', timeoutMs: 2_500 },
  ...extra,
});
const server = `
const http = require('node:http');
const fs = require('node:fs');
const value = fs.existsSync('output') ? fs.readFileSync('output', 'utf8') : 'alive';
http.createServer((request, response) => {
  response.end(value);
}).listen(Number(process.argv[2]), '127.0.0.1', () => {
  console.log('serving ' + value);
});
`;

const routeChecks = {
  instance: { listeners: { panel: {} } },
  routes: { dial: { listener: 'panel', match: { kind: 'prefix', path: '/' }, target: 'lamp', websocket: true } },
  checks: {
    direct: { url: reference('services.lamp.origin'), status: 200 },
    gateway: { url: reference('listeners.panel.origin'), status: 200 },
  },
};

async function fixture(t: TestContext, data: object, files: Record<string, string> = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'workbench-execution-')));
  const sessions: Session[] = [];
  t.after(async () => {
    for (const { child, closed } of sessions) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    }
    await rm(base, { recursive: true, force: true });
  });
  const tree = join(base, 'tree');
  const store = join(base, 'runs');
  const authority = { launcher, grantStore: join(base, 'grants'), executableDirs: [dirname(process.execPath)] };
  await Promise.all([tree, store, authority.grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(manifest(data)));
  for (const [name, value] of Object.entries(files)) {
    await mkdir(dirname(join(tree, name)), { recursive: true });
    await writeFile(join(tree, name), value);
  }
  const { reviewId } = await reviewTrust({ tree }, authority);
  await enrollTrust({ tree }, authority, reviewId);
  return { tree, store, authority, sessions };
}

function command(f: Fixture, action: string, ...args: string[]) {
  const child = spawn(process.execPath, [launcher, action, ...args, '--tree', f.tree, '--run-store', f.store,
    ...(action === 'up' ? ['--grant-store', f.authority.grantStore] : []), '--json'], {
    env: { TMPDIR: dirname(f.tree) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const ready = Promise.withResolvers<Data>();
  child.stdout.setEncoding('utf8').on('data', (data: string) => {
    stdout += data;
    try { ready.resolve(json(stdout)); } catch {}
  });
  child.stderr.setEncoding('utf8').on('data', (data: string) => { stderr += data; });
  const output = () => { try { return json(stdout); } catch { return undefined; } };
  const deadline = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  }, 25_000).unref();
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject).once('close', resolve);
  }).then(code => {
    clearTimeout(deadline);
    return { code, stdout, stderr, result: output() };
  });
  f.sessions.push({ child, closed });
  return { child, closed, ready: ready.promise };
}

async function until<T>(read: () => Promise<T | false | undefined>, limit = 15_000) {
  const end = Date.now() + limit;
  do {
    const result = await read();
    if (result) return result;
    await delay(45);
  } while (Date.now() < end);
  assert.fail('Expected runtime state was not reached');
}

async function up(f: Fixture) {
  const started = command(f, 'up');
  const result = snapshot(await Promise.race([
    started.ready,
    started.closed.then(({ code, stderr }) => assert.fail(`up exited ${code}: ${stderr}`)),
  ]));
  assert.equal(result.status, 'ready');
  return { ...started, result };
}

async function childFailure(f: Fixture, code: string, step: string) {
  const result = await command(f, 'up').closed;
  assert.equal(result.code, 1, result.stderr);
  const failure = field(json(present(result.stderr.trim().split('\n').at(-1))), 'error');
  const error = { code: field(failure, 'code'), step: field(failure, 'step'), log: field(failure, 'log'),
    runId: textField(failure, 'runId'), get exitCode() { return field(failure, 'exitCode'); } };
  assert.equal(error.code, code, result.stderr);
  assert.equal(error.step, step);
  assert.equal(typeof error.log, 'string');
  const record = json(await readFile(join(f.store, error.runId + '.json'), 'utf8'));
  assert.equal(field(record, 'status'), 'failed');
  assert.ok(listField(record, 'processes').length);
  assert.ok(listField(record, 'processes').every(item => field(item, 'state') === 'removed'));
  return error;
}

async function list(f: Fixture) {
  const { code, result, stderr } = await command(f, 'ls').closed;
  assert.equal(code, 0, stderr);
  return snapshot(field(present(result), 'runs', 0));
}

async function contents(endpoint: {origin: string}) {
  const response = await fetch(endpoint.origin, { signal: AbortSignal.timeout(1_500) });
  return response.text();
}

void test('jobs respect stages, successful dependencies, a skipped conditional and independent warnings', async (t) => {
  const f = await fixture(t, {
    inputs: { optional: { type: 'boolean', default: false } },
    jobs: {
      after: { argv: [process.execPath, 'job.cjs', 'after'], stage: 'afterReady', needs: ['first'] },
      warning: { argv: [process.execPath, 'job.cjs', 'warning'], stage: 'beforeReady', onFailure: 'warn' },
      first: { argv: [process.execPath, 'job.cjs', 'first'], stage: 'beforeReady', needs: ['skipped'] },
      skipped: { argv: [process.execPath, 'job.cjs', 'skipped'], stage: 'beforeReady', enabledBy: 'optional' },
    },
    services: { lamp: web({ needs: ['first'] }) },
  }, {
    'serve.cjs': server.replace("console.log('serving ' + value);", "fs.appendFileSync('order', 'service\\n');"),
    'job.cjs': `const fs = require('node:fs');
      fs.appendFileSync('order', process.argv[2] + '\\n');
      if (process.argv[2] === 'warning') process.exit(5);`,
  });
  const live = await up(f);
  const order = (await readFile(join(f.tree, 'order'), 'utf8')).trim().split('\n');
  assert.deepEqual(order.filter((phase) => phase !== 'warning'), ['first', 'service', 'after']);
  const status = await list(f);
  assert.equal(field(status.data, 'jobs', 'skipped', 'status'), 'skipped');
  assert.equal(field(status.data, 'jobs', 'warning', 'status'), 'warned');
  assert.equal(field(status.data, 'jobs', 'warning', 'exitCode'), 5);
  const down = await command(f, 'down', live.result.id).closed;
  assert.equal(down.code, 0, down.stderr);
  assert.deepEqual(field(present(down.result), 'issues'), []);
  assert.equal((await live.closed).code, 0);
});

void test('reports job exit, denies its dependent, and succeeds after correcting the job', async (t) => {
  const f = await fixture(t, {
    jobs: {
      compile: { argv: [process.execPath, 'job.cjs'], stage: 'beforeReady', onFailure: 'warn' },
      prepare: { argv: [process.execPath, 'prepare.cjs'], stage: 'beforeReady', needs: ['compile'] },
    },
    services: { lamp: web({ needs: ['prepare'] }) },
  }, { 'job.cjs': "console.error('synthetic job failure'); process.exit(7);", 'prepare.cjs': '', 'serve.cjs': server });
  const error = await childFailure(f, 'DEPENDENCY_FAILED', 'prepare');
  const logs = await command(f, 'logs', error.runId).closed;
  assert.equal(logs.code, 0, logs.stderr);
  assert.match(textField(present(logs.result), 'text'), /synthetic job failure/);
  assert.equal(field((await list(f)).data, 'jobs', 'compile', 'exitCode'), 7);
  await writeFile(join(f.tree, 'job.cjs'), '');
  const live = await up(f);
  assert.equal(await contents(live.result.endpoint), 'alive');
  t.diagnostic(`job exit 7, up exit 1, failed run ${error.runId} drained, rerun ${live.result.id} ready`);
});

void test('reports native startup exit with the program exit code', async (t) => {
  const f = await fixture(t, { services: { lamp: web() } }, { 'serve.cjs': 'process.exit(13);' });
  const early = await childFailure(f, 'WORKLOAD_EXITED', 'lamp');
  assert.equal(early.exitCode, 13);
});

void test('port ownership accepts a server spawned by the native command', async (t) => {
  const f = await fixture(t, {
    services: { lamp: web({ argv: [process.execPath, 'parent.cjs', reference('services.lamp.hostPort')] }) },
  }, {
    'parent.cjs': `
      const child = require('node:child_process').spawn(process.execPath, ['serve.cjs', process.argv[2]],
        { stdio: 'inherit' });
      child.on('exit', (code) => { process.exitCode = code ?? 1; });
    `,
    'serve.cjs': server,
  });
  const { result } = await up(f);
  assert.equal(await contents(result.endpoint), 'alive');
});

async function foreignListener(t: TestContext, port: number, reusePort = false) {
  let hits = 0;
  const listener = createServer((_request, response) => {
    hits++;
    response.end('outside the run');
  });
  t.after(() => new Promise<void>((resolve, reject) => {
    listener.close(error => error ? reject(error) : resolve());
    listener.closeAllConnections();
  }));
  listener.listen({ port, host: '127.0.0.1', reusePort });
  await once(listener, 'listening');
  return () => hits;
}

void test('port ownership refuses readiness when an outside process listens on the assigned port', async (t) => {
  const f = await fixture(t, { services: { lamp: web() } }, { 'serve.cjs': `
    require('node:fs').writeFileSync('assigned-port', process.argv[2]);
    setInterval(() => {}, 1_000);
  ` });
  const startup = command(f, 'up');
  const port = await until(() => readFile(join(f.tree, 'assigned-port'), 'utf8').catch(() => undefined));
  const hits = await foreignListener(t, Number(port));
  const { code, stderr } = await startup.closed;
  assert.equal(code, 1, stderr);
  assert.equal(field(json(stderr), 'error', 'code'), 'ENDPOINT_OWNERSHIP');
  assert.equal(hits(), 0);
});

void test('port ownership detects takeover after readiness and blocks the gateway and checks', async (t) => {
  const f = await fixture(t, { ...routeChecks, services: { lamp: web() } }, { 'serve.cjs': server
    .replace('http.createServer', 'const app = http.createServer') + `
    const watch = setInterval(() => {
      if (!fs.existsSync('release-port')) return;
      clearInterval(watch);
      app.close(() => fs.writeFileSync('port-closed', 'yes'));
      app.closeAllConnections();
    }, 20);
    setInterval(() => {}, 1_000);
  ` });
  const { result } = await up(f);
  await writeFile(join(f.tree, 'release-port'), '');
  await until(() => readFile(join(f.tree, 'port-closed'), 'utf8').catch(() => undefined));
  const hits = await foreignListener(t, result.endpoint.port);
  await until(async () => (await list(f)).reason === 'ENDPOINT_OWNERSHIP');
  const before = hits();
  const denied = await fetch(result.listener.origin, { signal: AbortSignal.timeout(3_000) });
  assert.equal(denied.status, 503);
  assert.equal(denied.headers.get('x-sbx-error-code'), 'ENDPOINT_OWNERSHIP');
  await present(denied.body).cancel();
  const upgrade = get(result.listener.origin, {
    agent: false, signal: AbortSignal.timeout(3_000), headers: {
      connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    },
  });
  upgrade.on('upgrade', (_response, socket) => socket.destroy());
  const response = await new Promise<IncomingMessage>((resolve, reject) => upgrade.once('response', resolve).once('error', reject));
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers['x-sbx-error-code'], 'ENDPOINT_OWNERSHIP');
  response.resume();
  const checked = await command(f, 'check', result.id).closed;
  assert.equal(checked.code, 1, checked.stderr);
  assert.deepEqual(listField(present(checked.result), 'checks').map(item => field(item, 'code')), ['ENDPOINT_OWNERSHIP', 'ENDPOINT_OWNERSHIP']);
  assert.equal((await list(f)).status, 'degraded');
  assert.equal(hits(), before, 'nothing reaches the outside listener once the run has reported it');
});

void test('port ownership preserves check refusal for another run’s endpoint', async (t) => {
  const f = await fixture(t, { ...routeChecks, services: { lamp: web() } }, { 'serve.cjs': server });
  const first = (await up(f)).result;
  const other = (await up(f)).result;
  const { httpAssertion } = await import('../src/run/checks.ts');
  for (const [phase, foreign] of [['hostEndpoint', other.endpoint], ['listener', other.listener]] as const) {
    const own = phase === 'listener' ? first.listener : first.endpoint;
    const namespace = phase === 'listener' ? 'listeners' : 'services';
    const check: HttpCheck = { id: 'own', location: { file: 'sandbox.yaml' }, environment: {}, references: [], argv: undefined,
      url: { kind: 'reference', phase, target: own.target, field: 'origin', path: namespace + '.' + own.target + '.origin',
        namespace, type: 'string', domain: 'string' } };
    const actual = await httpAssertion(check, { value: () => foreign.origin, argv: () => assert.fail('unexpected command') }, () => ({
      ...(phase === 'listener' ? foreign : own), current: () => true,
    }), AbortSignal.timeout(3_000), first);
    assert.deepEqual(actual, { code: 'CHECK_IDENTITY' });
  }
});

void test('port ownership rejects a foreign SO_REUSEPORT listener beside the workload on Linux', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const f = await fixture(t, { ...routeChecks, services: { lamp: web() } }, { 'serve.cjs': server.replace(
    ".listen(Number(process.argv[2]), '127.0.0.1',", ".listen({ port: Number(process.argv[2]), host: '127.0.0.1', reusePort: true },",
  ) });
  const { result } = await up(f);
  const hits = await foreignListener(t, result.endpoint.port, true);
  await until(async () => (await list(f)).reason === 'ENDPOINT_OWNERSHIP');
  const before = hits();
  const reply = await fetch(result.listener.origin, { signal: AbortSignal.timeout(3_000) });
  assert.equal(reply.status, 503);
  assert.equal(reply.headers.get('x-sbx-error-code'), 'ENDPOINT_OWNERSHIP');
  await present(reply.body).cancel();
  assert.equal(hits(), before);
});

void test('a ready native workload that exits is reported as exited, not as unowned', async (t) => {
  const argv = { argv: [process.execPath, '-e', ''], environment: { LAMP: reference('services.lamp.origin') } };
  const f = await fixture(t, { ...routeChecks, checks: { ...routeChecks.checks, argv }, services: { lamp: web() } }, { 'serve.cjs': server + `
    setInterval(() => { if (fs.existsSync('stop-now')) process.exit(3); }, 20);
  ` });
  const { result } = await up(f);
  await writeFile(join(f.tree, 'stop-now'), '');
  await until(async () => (await list(f)).reason === 'WORKLOAD_EXITED');
  assert.equal((await list(f)).status, 'degraded');
  const reply = await fetch(result.listener.origin, { signal: AbortSignal.timeout(3_000) });
  assert.equal(reply.status, 503);
  assert.equal(reply.headers.get('x-sbx-error-code'), null);
  await present(reply.body).cancel();
  const checked = await command(f, 'check', result.id).closed;
  assert.equal(checked.code, 1, checked.stderr);
  assert.deepEqual(listField(present(checked.result), 'checks').map(item => [field(item, 'id'), field(item, 'code')]),
    [['direct', 'CHECK_UNAVAILABLE'], ['gateway', 'CHECK_IDENTITY'], ['argv', 'CHECK_UNAVAILABLE']]);
  assert.equal((await list(f)).reason, 'WORKLOAD_EXITED');
});

void test('forwarded requests reuse a recent ownership observation', async (t) => {
  const f = await fixture(t, { ...routeChecks, services: { lamp: web() } }, { 'serve.cjs': server });
  const { runWorkloads } = await import('../src/run/runtime.ts');
  const stop = new AbortController();
  const ready = Promise.withResolvers<Ready>();
  let reads = 0;
  const running = runWorkloads({ tree: f.tree }, f.authority, {
    ...f, signal: stop.signal, onReady: ready.resolve, pollMs: 50,
    async verifyListener() { reads++; return true; },
  });
  try {
    const result = await Promise.race([ready.promise, running.then(() => assert.fail('Run stopped before readiness'))]);
    const before = reads;
    for (let i = 0; i < 40; i++) {
      assert.equal((await contents({ origin: present(result.listeners[0]).origin })), 'alive');
    }
    assert.ok(reads - before < 10, `40 requests started ${reads - before} lookups`);
  } finally {
    stop.abort();
    await running;
  }
});

void test('port ownership fails closed when the ownership source cannot be read', async (t) => {
  const f = await fixture(t, { ...routeChecks, services: { lamp: web() } }, { 'serve.cjs': server });
  const { listRuns, runWorkloads } = await import('../src/run/runtime.ts');
  const stop = new AbortController();
  const ready = Promise.withResolvers<Ready>();
  let unreadable = false;
  const running = runWorkloads({ tree: f.tree }, f.authority, {
    ...f, signal: stop.signal, onReady: ready.resolve, pollMs: 50,
    async verifyListener() {
      if (unreadable) throw Object.assign(new Error('Ownership data denied'), { code: 'EACCES' });
      return true;
    },
  });
  try {
    const result = await Promise.race([ready.promise, running.then(() => assert.fail('Run stopped before readiness'))]);
    unreadable = true;
    await until(async () => (await listRuns(f)).runs[0]?.status === 'unknown');
    const denied = await fetch(present(result.listeners[0]).origin, { signal: AbortSignal.timeout(3_000) });
    assert.equal(denied.status, 503);
    assert.equal(denied.headers.get('x-sbx-error-code'), 'ENDPOINT_OWNERSHIP');
    await present(denied.body).cancel();
    const checked = await command(f, 'check', result.id).closed;
    assert.equal(checked.code, 1, checked.stderr);
    assert.deepEqual(listField(present(checked.result), 'checks').map(item => field(item, 'code')), ['ENDPOINT_OWNERSHIP', 'ENDPOINT_OWNERSHIP']);
    await until(async () => {
      const [run] = (await listRuns(f)).runs;
      return run?.status === 'unknown' && field(json(JSON.stringify(run)), 'evidence', 'reason') === 'ENDPOINT_OWNERSHIP';
    });
    unreadable = false;
    const recovered = await command(f, 'check', result.id).closed;
    assert.equal(recovered.code, 0, recovered.stderr);
  } finally {
    stop.abort();
    await running;
  }
});

void test('preflight rejects an unsupported native binding before allocating a run', async (t) => {
  const f = await fixture(t, { services: { lamp: web({ endpoint: { bind: '::1', port: 'auto' } }) } });
  const result = await command(f, 'up').closed;
  assert.equal(result.code, 2, result.stderr);
  assert.equal(field(json(result.stderr), 'error', 'code'), 'RUN_UNSUPPORTED');
  assert.deepEqual(await readdir(f.store), []);
});

void test('a started dependency can launch its consumer before the provider is healthy', async (t) => {
  const f = await fixture(t, {
    services: {
      lamp: web(),
      helper: native('helper.cjs', { needs: ['lamp'] }),
    },
  }, {
    'serve.cjs': server.replace('response.end(value);',
      "response.statusCode = fs.existsSync('helper-started') ? 200 : 503; response.end(value);"),
    'helper.cjs': "require('node:fs').writeFileSync('helper-started', 'yes'); setInterval(() => {}, 1000);",
  });
  assert.equal((await up(f)).result.status, 'ready');
});

void test('probes an owned native TCP listener and retries a reported collision with a fresh port', async (t) => {
  const f = await fixture(t, { services: { lamp: web({ probe: { kind: 'tcp', timeoutMs: 2_500 } }) } }, {
    'serve.cjs': `
      const fs = require('node:fs');
      const port = Number(process.env.SBX_PORT);
      if (!fs.existsSync('first-port')) {
        fs.writeFileSync('first-port', String(port));
        process.exit(98);
      }
      require('node:net').createServer((socket) => socket.end()).listen(port, '127.0.0.1');
    `,
  });
  const result = await up(f);
  const first = Number(await readFile(join(f.tree, 'first-port'), 'utf8'));
  assert.notEqual(result.result.endpoint.port, first);
});

void test('reports stale evidence as unknown and an absent owned resource as degraded', async (t) => {
  const f = await fixture(t, { services: { lamp: { run: 'container', workload: { image: 'busybox:1.37' } } } });
  const { runWorkloads, listRuns } = await import('../src/run/runtime.ts');
  interface Item { id: string; labels: Record<string, string>; running: boolean; exitCode: number }
  const objects = new Map<string, Item>();
  let resource: string | undefined;
  const engine = {
    type: 'fake', identify: async () => 'fictional-engine',
    exec: () => assert.fail('unexpected exec'), logs: async () => '',
    state: async (id: string) => objects.get(id) ?? null,
    image: async () => ({ id: 'fictional-image', volumes: [] }),
    plan: async (requests: import('../src/run/runtime-contracts.ts').ResourceRequest[]) => requests,
    async create({ kind, marks: labels }: import('../src/run/runtime-contracts.ts').ResourceRequest) {
      const id = kind + '-identity';
      const item = { id, labels, running: kind === 'workload', exitCode: 0 };
      objects.set(id, item);
      if (kind === 'workload') resource = id;
      return { id };
    },
    inspect: async (_kind: string, id: string) => objects.get(id) ?? null,
    start: async () => [],
    async remove(_kind: string, id: string) { objects.delete(id); },
  };
  const stop = new AbortController();
  const running = runWorkloads({ tree: f.tree }, f.authority, { ...f, engine, signal: stop.signal, pollMs: 50 });
  try {
    await until(async () => (await listRuns(f)).runs[0]?.status === 'ready');
    const stale = (await listRuns({ ...f, clock: () => Date.now() + 60_000 })).runs[0];
    assert.ok(stale);
    assert.equal(stale.status, 'unknown');
    assert.equal(stale.reason, 'EVIDENCE_STALE');
    objects.delete(present(resource));
    const degraded = await until(async () => {
      const status = (await listRuns(f)).runs[0];
      return status?.status === 'degraded' && status;
    });
    assert.equal(field(json(JSON.stringify(degraded)), 'evidence', 'reason'), 'RESOURCE_MISSING');
  } finally {
    stop.abort();
    await running;
  }
  assert.equal(objects.size, 0);
});

void test('queues mid-build edits, keeps the last good output on failure, and reloads one of two runs', async (t) => {
  const data = {
    jobs: { build: {
      argv: [process.execPath, 'build.cjs'], stage: 'build', inputs: ['input'], outputs: ['output'], consumers: ['lamp'],
    } },
    services: { lamp: web() },
  };
  const build = `const fs = require('node:fs');
    const value = fs.readFileSync('input', 'utf8');
    fs.writeFileSync('building', value);
    setTimeout(() => {
      const output = value === 'other' ? require('node:path').join(process.env.SBX_BUILD_STAGE, 'output') : 'output';
      fs.writeFileSync(output, value);
      if (value === 'broken') process.exit(4);
    }, value === 'middle' ? 450 : 30);`;
  const a = await fixture(t, data, { input: 'first', 'serve.cjs': server, 'build.cjs': build });
  const b = await fixture(t, data, { input: 'other', 'serve.cjs': server, 'build.cjs': build });
  const [one, two] = await Promise.all([up(a), up(b)]);
  assert.equal(await contents(one.result.endpoint), 'first');
  assert.equal(await contents(two.result.endpoint), 'other');
  await writeFile(join(a.tree, 'input'), 'middle');
  await until(async () => (await readFile(join(a.tree, 'building'), 'utf8')) === 'middle');
  await writeFile(join(a.tree, 'input'), 'latest');
  const changed = await until(async () => {
    const state = await list(a);
    return state.status === 'ready' && state.buildGeneration > one.result.buildGeneration && state;
  });
  assert.equal(await contents(changed.endpoint), 'latest');
  assert.notEqual(changed.lampGeneration, one.result.lampGeneration);
  await writeFile(join(a.tree, 'input'), 'broken');
  const failed = await until(async () => {
    const state = await list(a);
    return state.status === 'degraded' && state.reason === 'BUILD_FAILED' && state;
  });
  assert.equal(field(failed.data, 'jobs', 'build', 'exitCode'), 4);
  assert.equal(failed.buildGeneration, changed.buildGeneration);
  assert.equal(await readFile(join(a.tree, 'output'), 'utf8'), 'latest');
  assert.equal(await contents(failed.endpoint), 'latest');
  await writeFile(join(a.tree, 'input'), 'fixed');
  const recovered = await until(async () => {
    const state = await list(a);
    return state.status === 'ready' && state.buildGeneration > changed.buildGeneration && state;
  });
  assert.equal(await contents(recovered.endpoint), 'fixed');
  assert.equal(await contents(two.result.endpoint), 'other');
  assert.equal((await list(b)).lampGeneration, two.result.lampGeneration);
  t.diagnostic(`first run build generations ${one.result.buildGeneration} → ${changed.buildGeneration} → ${failed.buildGeneration} on failure → ${recovered.buildGeneration} on recovery`);
});

void test('a live TTL stops the owned process and its loopback endpoint', async (t) => {
  const f = await fixture(t, { instance: { ttlSeconds: 4 }, services: { lamp: web() } }, { 'serve.cjs': server });
  const live = await up(f);
  const result = await live.closed;
  assert.equal(result.code, 0, result.stderr);
  assert.equal((await list(f)).status, 'stopped');
  await assert.rejects(contents(live.result.endpoint));
  const record = json(await readFile(join(f.store, live.result.id + '.json'), 'utf8'));
  assert.ok(listField(record, 'processes').every(item => field(item, 'state') === 'removed'));
});

void test('GC verifies a native drain after abrupt supervisor exit, including a descendant listener', async (t) => {
  const launchDescendant = `
    require('node:child_process').spawn(process.execPath, ['descendant.cjs'], { stdio: 'ignore' });
  `;
  const f = await fixture(t, { services: { lamp: web() } }, {
    'serve.cjs': launchDescendant + server,
    'descendant.cjs': `
      const http = require('node:http');
      const listener = http.createServer((request, response) => response.end('descendant'));
      listener.listen(0, '127.0.0.1', () => {
        require('node:fs').writeFileSync('descendant-port', String(listener.address().port));
      });
    `,
  });
  const live = await up(f);
  const port = await until(() => readFile(join(f.tree, 'descendant-port'), 'utf8').catch(() => null));
  assert.equal(await contents({ origin: 'http://127.0.0.1:' + port }), 'descendant');
  live.child.kill('SIGKILL');
  await live.closed;
  const preview = await until(async () => {
    const { result } = await command(f, 'gc').closed;
    return !!result && listField(result, 'candidates').some(item => field(item, 'id') === live.result.id && field(item, 'reason') === 'dead');
  });
  assert.ok(preview);
  const gc = await command(f, 'gc', '--apply').closed;
  assert.equal(gc.code, 0, gc.stderr);
  assert.equal(field(present(gc.result), 'results', 0, 'record', 'status'), 'stopped');
  assert.ok(listField(present(gc.result), 'results', 0, 'record', 'processes').every(item => field(item, 'state') === 'removed'));
  await assert.rejects(contents({ origin: 'http://127.0.0.1:' + port }));
  await assert.rejects(contents(live.result.endpoint));
});

void test('refuses a build output that would replace sources, before any build runs', async (t) => {
  for (const [name, job, service] of [
    ['an input', { inputs: ['src/main.txt'], outputs: ['src'] }, {}],
    ['a watch path', { inputs: ['input'], outputs: ['src'] }, { watch: ['src/main.txt'] }],
    ['the build directory', { inputs: ['input'], outputs: ['src'], cwd: 'src' }, {}],
    ['the overlay', { inputs: ['input'], outputs: ['sandbox.yaml'] }, {}],
  ] as const) {
    await t.test(name, async (t) => {
      const f = await fixture(t, {
        services: { app: native('idle.cjs', service) },
        jobs: { make: { argv: [process.execPath, 'build.cjs'], stage: 'build', consumers: ['app'], ...job } },
      }, {
        input: 'first',
        'idle.cjs': 'setInterval(() => {}, 1000);',
        'build.cjs': "require('node:fs').writeFileSync('ran', ''); process.exit(1);",
        'src/main.txt': 'original',
        'src/build.cjs': "require('node:fs').writeFileSync('../ran', ''); process.exit(1);",
      });
      const { code, stderr } = await command(f, 'up').closed;
      assert.equal(code, 2, stderr);
      assert.equal(field(json(stderr), 'error', 'code'), 'RUN_UNSUPPORTED');
      await assert.rejects(readFile(join(f.tree, 'ran')), { code: 'ENOENT' });
      assert.equal(await readFile(join(f.tree, 'src', 'main.txt'), 'utf8'), 'original');
    });
  }
});
