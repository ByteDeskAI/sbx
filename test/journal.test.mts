import type { TestContext } from 'node:test';
import type { Authority } from '../src/trust/contracts.ts';
import type { Checked } from '../src/run/supervisor.ts';
import type { Recovery } from '../src/run/recovery.ts';
import type { ProcessIdentity } from '../src/run/processes.ts';
import type { RuntimeFactory } from '../src/plugins/runtime-port.ts';
import type { Data } from '../src/compose/yaml.ts';
import { runtimeProviders } from '../src/run/providers.ts';
import { validRecord } from '../src/run/journal.ts';
import { ChildProcess } from 'node:child_process';
import { field, json, listField, objectField, present, textField } from './json.mts';

type Fixture = Awaited<ReturnType<typeof fixture>> & {processes?: Recovery['processes']};
interface Reply { status: number | string | null | undefined; stdout: string; stderr: string }
type FakeObject = NonNullable<Awaited<ReturnType<FakeEngine['inspect']>>>;
function recovered(item: Data): FakeObject {
  const id = textField(item, 'id'), kind = field(item, 'kind');
  assert.ok(kind === 'network' || kind === 'container' || kind === 'volume');
  const labels: Record<string, string> = {};
  for (const [key, value] of Object.entries(objectField(item, 'labels'))) {
    assert.equal(typeof value, 'string');
    if (typeof value === 'string') labels[key] = value;
  }
  const name = 'interrupted';
  return { id, kind, labels, name, intent: { engine: 'fake', kind, name, marks: labels, sealed: [] } };
}
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRegistry } from '../src/providers/registry.ts';
import { RunError } from '../src/run/errors.ts';
import { marks, objectName } from '../src/run/store.ts';
import { ownedDirectory } from '../src/trust/identity.ts';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { FakeEngine } from './conformance/fakes.ts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const compose = 'services:\n  lantern:\n    image: busybox:1.37\n';
const now = Date.UTC(2026, 0, 1);

async function fixture(t: TestContext, document = compose, enroll = true) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'workbench-journal-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const tree = join(base, 'tree');
  const store = join(base, 'runs');
  const grantStore = join(base, 'grants');
  await Promise.all([tree, store, grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'compose.yaml'), document);
  const authority: Authority = { launcher, grantStore };
  if (enroll) {
    const { reviewId } = await reviewTrust({ tree }, authority);
    await enrollTrust({ tree }, authority, reviewId);
  }
  const engine = new FakeEngine();
  return { base, tree, store, authority, engine, clock: () => now };
}

async function begin(f: Fixture, effect: (checked: Checked<undefined>) => unknown = ({ run }) => run.create('network', 'bridge')) {
  const { superviseRun } = await import('../src/run/supervisor.ts');
  return superviseRun({ tree: f.tree }, f.authority, f, effect);
}

async function down(f: Fixture, id: string) {
  const { downRun } = await import('../src/run/supervisor.ts');
  return downRun({ ...f, id });
}

async function gc(f: Fixture, apply = false) {
  const { collectRuns } = await import('../src/run/supervisor.ts');
  return collectRuns({ ...f, apply });
}

async function saved(f: Fixture, id: string) {
  const record: unknown = json(await readFile(join(f.store, id + '.json'), 'utf8'));
  const storeId = textField(json(await readFile(join(f.store, '.store.json'), 'utf8')), 'id');
  assert.ok(validRecord(record, id, storeId));
  return record;
}

const removals = (engine: FakeEngine) => engine.mutations.filter(([action]) => action === 'remove').map(([, id]) => id);

void test('approval precedes store and engine effects, and supplies the checked snapshot', async (t) => {
  const f = await fixture(t);
  const manifest = join(f.tree, 'compose.yaml');
  await writeFile(manifest, compose.replace('busybox:1.37', 'docker.io/library/busybox:1.37'));
  await assert.rejects(begin(f), { code: 'TRUST_IMAGE' });
  assert.deepEqual(f.engine.calls, []);
  assert.deepEqual(await readdir(f.store), []);
  await writeFile(manifest, compose);
  await begin(f, ({ plan, executables }) => {
    assert.equal(plan.workloads[0]?.image, 'busybox:1.37');
    assert.deepEqual(executables, []);
  });
});

void test('two stores with identical engine display names remove only their own exact IDs', async (t) => {
  const one = await fixture(t);
  const two = await fixture(t);
  two.engine = one.engine;
  const first = await begin(one, async ({ run }) => {
    const network = await run.create('network', 'bridge');
    await run.create('volume', 'scratch');
    await run.create('container', 'lamp', { image: 'busybox:1.37', network: { id: network, aliases: ['lamp'] } });
  });
  const second = await begin(two);
  const ids = first.record.resources.map(({ id }) => id);
  assert.notEqual(first.record.storeId, second.record.storeId);
  assert.notEqual(first.record.generation, first.record.id);
  assert.equal(present(one.engine.objects.get(present(ids[0]))).name, present(one.engine.objects.get(present(second.record.resources[0]?.id))).name);
  assert.equal((await stat(join(one.store, first.record.id + '.json'))).mode & 0o777, 0o600);

  await writeFile(join(one.tree, 'sandbox.yaml'), ': invalid\n  - [');
  await rm(one.authority.grantStore, { recursive: true });
  assert.equal((await down(one, first.record.id)).record.status, 'stopped');
  assert.deepEqual(removals(one.engine), ids.toReversed());
  assert.deepEqual([...one.engine.objects.keys()], [second.record.resources[0]?.id]);
  assert.equal((await saved(one, first.record.id)).status, 'stopped');
  await down(one, first.record.id);
  assert.deepEqual(removals(one.engine), ids.toReversed());
  await down(two, second.record.id);
});

void test('stale lifetime and changed engine preserve records with zero foreign mutations', async (t) => {
  const f = await fixture(t);
  const { record } = await begin(f);
  const id = present(record.resources[0]?.id);
  f.engine.identity = 'replacement-engine';
  const before = f.engine.calls.length;
  const wrongEngine = await down(f, record.id);
  assert.deepEqual(wrongEngine.issues.map(({ code }) => code), ['ENGINE_CHANGED']);
  assert.deepEqual(f.engine.calls.slice(before), ['identify']);
  f.engine.identity = present(record.engine);
  present(f.engine.objects.get(id)).labels['io.sandbox.generation'] = 'stale-generation';
  const wrongGeneration = await down(f, record.id);
  assert.deepEqual(wrongGeneration.issues.map(({ code }) => code), ['OWNERSHIP_MISMATCH']);
  assert.deepEqual(removals(f.engine), []);
  assert.equal((await saved(f, record.id)).resources[0]?.id, id);
});

void test('create intent reaches disk first; a lost reply is settled by its marks and known IDs roll back', async (t) => {
  const f = await fixture(t);
  let runId = '';
  await assert.rejects(begin(f, async ({ run }) => {
    runId = run.id;
    const network = await run.create('network', 'bridge');
    assert.equal((await saved(f, runId)).resources[0]?.id, network);
    f.engine.beforeCreate = async () => {
      const { resources } = await saved(f, runId);
      assert.equal(resources[1]?.kind, 'container');
      assert.equal(resources[1]?.id, undefined);
      assert.equal(resources[1]?.state, 'intent');
    };
    f.engine.lostReply = true;
    await run.create('container', 'lamp', { image: 'busybox:1.37', network: { id: network, aliases: ['lamp'] } });
  }), (error) => Boolean(runId) && error instanceof Error && 'runId' in error && error.runId === runId);
  const [known, ambiguous] = f.engine.mutations.filter(([action]) => action === 'create').map(([, id]) => id);
  // The object whose reply was lost carries the intent's marks, so it is adopted and removed first.
  assert.deepEqual(removals(f.engine), [ambiguous, known]);
  assert.deepEqual([...f.engine.objects.keys()], []);
  const result = await down(f, runId);
  assert.deepEqual(result.issues, []);
  assert.deepEqual((await saved(f, runId)).resources.map(({ id, state }) => [id, state]),
    [[known, 'removed'], [ambiguous, 'removed']]);
});

void test('GC resumes an abrupt supervisor exit using only the exact IDs that reached disk', async (t) => {
  const f = await fixture(t);
  const script = join(f.base, 'crash.mjs');
  const proof = join(f.base, 'engine-objects.json');
  const options = JSON.stringify({
    tree: f.tree, authority: f.authority, store: f.store, proof, identity: f.engine.identity,
  });
  await writeFile(script, `
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { superviseRun } from ${JSON.stringify(new URL('../src/run/supervisor.ts', import.meta.url).href)};
const { tree, authority, store, proof, identity } = ${options};
const objects = [];
const engine = {
  async identify() { return identity; },
  async inspect(_kind, id) { return objects.find((object) => object.id === id); },
  async plan(requests) { return requests; },
  async create({ kind, marks: labels }) {
    const id = randomBytes(32).toString('hex');
    objects.push({ id, kind: kind === 'workload' ? 'container' : kind, labels });
    await writeFile(proof, JSON.stringify(objects));
    if (kind === 'workload') process.exit(43);
    return { id };
  },
};
await superviseRun({ tree }, authority, { store, engine }, async ({ run }) => {
  await run.create('network', 'bridge');
  await run.create('container', 'lamp');
});
`);
  const crash = spawnSync(process.execPath, [script], { cwd: f.base, env: {}, encoding: 'utf8', timeout: 8000 });
  assert.ifError(crash.error);
  assert.equal(crash.status, 43, crash.stderr);
  const proofData = json(await readFile(proof, 'utf8'));
  const known = recovered(field(proofData, 0)), uncertain = recovered(field(proofData, 1));
  f.engine.objects = new Map([[known.id, known], [uncertain.id, uncertain]]);
  const { candidates } = await gc(f);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.reason, 'interrupted');
  const resolution = present((await gc(f, true)).results[0]);
  assert.ok('record' in resolution);
  const { record, issues } = resolution;
  assert.equal(record.id, candidates[0]?.id);
  // The container made just before the exit is found by the intent's marks, adopted and removed.
  assert.equal(record.status, 'stopped');
  assert.deepEqual(issues, []);
  assert.deepEqual(removals(f.engine), [uncertain.id, known.id]);
  assert.deepEqual([...f.engine.objects.keys()], []);
});

void test('a reused PID is never signalled, and a matching start identity gets the verified handle', async (t) => {
  const f: Fixture = await fixture(t);
  const stopped: ProcessIdentity[] = [];
  const live = new Map([[111, 'replacement'], [222, 'same-process']]);
  f.processes = {
    async inspect(pid) {
      if (!live.has(pid)) return null;
      const identity = { pid, start: present(live.get(pid)) };
      return { ...identity, handle: { identity, child: new ChildProcess(), closed: false, exit: Promise.resolve({code: 0, signal: null}), drained: Promise.resolve() } };
    },
    async stop(handle) { stopped.push(handle.identity); },
  };
  const { record } = await begin(f, async ({ run }) => {
    await run.recordProcess({ pid: 111, start: 'old-process' });
    await run.recordProcess({ pid: 222, start: 'same-process' });
  });
  const result = await down(f, record.id);
  assert.deepEqual(stopped, [{ pid: 222, start: 'same-process' }]);
  assert.deepEqual(result.issues.map(({ code }) => code), ['PROCESS_IDENTITY_CHANGED']);
  assert.equal((await saved(f, record.id)).processes[0]?.pid, 111);
});

void test('GC previews expiry without writes, retries after outage, and skips an unexpired run', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.tree, 'sandbox.yaml'), 'apiVersion: sandbox/v1alpha1\ninstance: {ttlSeconds: 5}\n');
  const { reviewId } = await reviewTrust({ tree: f.tree }, f.authority);
  await enrollTrust({ tree: f.tree }, f.authority, reviewId);
  const expired = (await begin(f)).record;
  const fresh = (await begin({ ...f, clock: () => now + 10_000 })).record;
  f.clock = () => now + 6000;
  const file = join(f.store, expired.id + '.json');
  const previous = await readFile(file, 'utf8');
  const preview = await gc(f);
  assert.deepEqual(preview.candidates, [{ id: expired.id, reason: 'expired' }]);
  assert.equal(await readFile(file, 'utf8'), previous);
  assert.deepEqual(removals(f.engine), []);

  f.engine.offline = true;
  const first = await gc(f, true);
  assert.equal(first.results[0]?.issues[0]?.code, 'ENGINE_UNAVAILABLE');
  assert.deepEqual(removals(f.engine), []);
  assert.equal((await saved(f, expired.id)).status, 'stopping');

  f.engine.offline = false;
  const retry = present((await gc(f, true)).results[0]);
  assert.ok('record' in retry);
  assert.equal(retry.record.status, 'stopped');
  assert.deepEqual(removals(f.engine), [expired.resources[0]?.id]);
  assert.deepEqual([...f.engine.objects.keys()], [fresh.resources[0]?.id]);
  assert.deepEqual((await gc(f, true)).candidates, []);
  await down(f, fresh.id);
});

void test('a per-run lock excludes cleanup during creation without locking a different run', async (t) => {
  const f = await fixture(t);
  const other = (await begin(f)).record;
  const { promise: entered, resolve: allocated } = Promise.withResolvers<string>();
  const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
  const creating = begin(f, async ({ run }) => {
    allocated(run.id);
    await blocked;
  });
  const id = await entered;
  try {
    await assert.rejects(down(f, id), { code: 'RUN_BUSY' });
    assert.equal((await down(f, other.id)).record.status, 'stopped');
  } finally {
    release();
    await creating;
  }
  assert.equal((await down(f, id)).record.status, 'stopped');
});

void test('CLI GC preview works on a private store without a manifest or an engine', async (t) => {
  const f = await fixture(t, '', false);
  const result = spawnSync(process.execPath, [
    launcher, 'gc', '--tree', f.tree, '--run-store', f.store, '--json',
  ], { cwd: f.base, env: {}, encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(json(result.stdout), { version: 1, apply: false, candidates: [], results: [] });
});

void test('a refused create leaves nothing pending, so the run can be fully cleaned up', async (t) => {
  const f = await fixture(t);
  const create = f.engine.create.bind(f.engine);
  f.engine.create = async (intent) => {
    if (intent.kind === 'volume') throw Object.assign(new RunError('ENGINE_OPERATION', 'Refused'), { refused: true });
    return create(intent);
  };
  const failure = await begin(f, async ({ run }) => {
    await run.create('network', 'bridge');
    await run.create('volume', 'paper');
  }).then(() => assert.fail('The refused create must fail startup.'), (error: unknown) => error);

  assert.ok(failure instanceof Error && 'issues' in failure && 'runId' in failure && typeof failure.runId === 'string');
  assert.deepEqual(failure.issues, []);
  const record = await saved(f, failure.runId);
  assert.equal(record.status, 'failed');
  assert.deepEqual(record.resources.map(({ kind, state }) => [kind, state]), [['network', 'removed']]);
  assert.equal(f.engine.objects.size, 0);

  const result = await down(f, failure.runId);
  assert.equal(result.record.status, 'stopped');
  assert.deepEqual(result.issues, []);
  assert.deepEqual((await gc(f)).candidates, []);
});

void test('the Docker backend marks a client refusal, and no other failure, as creating nothing', async (t) => {
  const { dockerBackend } = await import('../src/run/docker.ts');
  const base = await mkdtemp(join(tmpdir(), 'wb-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const socket = join(base, 's');
  let status: number;
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end('{"message":"no"}');
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const name = 'workbench-run-00000000-0000-0000-0000-000000000000-00000000-0000-0000-0000-000000000000';

  for (const [code, refused] of [[400, true], [409, true], [500, false]] as const) {
    status = code;
    const engine = dockerBackend(socket);
    const [intent] = await engine.plan([{ kind: 'volume', name, marks: {} }]);
    await assert.rejects(engine.create(present(intent)),
      (error) => error instanceof RunError && error.code === 'ENGINE_OPERATION' && 'refused' in error && error.refused === refused);
    engine.close();
  }
});

// A lost create reply: the network is recorded, the container exists and its intent has no ID.
async function lostReply(f: Fixture) {
  const from = f.engine.mutations.length;
  let runId = '';
  await assert.rejects(begin(f, async ({ run }) => {
    runId = run.id;
    const network = await run.create('network', 'bridge');
    f.engine.lostReply = true;
    await run.create('container', 'lamp', { image: 'busybox:1.37', network: { id: network, aliases: ['lamp'] } });
  }));
  f.engine.lostReply = false;
  const [known, ambiguous] = f.engine.mutations.slice(from).filter(([action]) => action === 'create').map(([, id]) => id);
  return { runId, known: present(known), ambiguous: present(ambiguous) };
}

void test('an engine with no lookup by marks leaves a lost reply uncertain and its object untouched', async (t) => {
  const f = await fixture(t);
  f.engine.capabilities = () => ['containers', 'networks', 'volumes'];
  const { runId, known, ambiguous } = await lostReply(f);
  assert.deepEqual(removals(f.engine), [known]);
  const result = await down(f, runId);
  assert.deepEqual(result.issues.map(({ code }) => code), ['CREATION_UNCERTAIN']);
  assert.equal((await saved(f, runId)).resources[1]?.state, 'intent');
  assert.deepEqual([...f.engine.objects.keys()], [ambiguous]);
  assert.ok(!f.engine.calls.some((call) => call?.[0] === 'find'));
});

void test('the marks lookup adopts exactly the intent\'s object, closes an empty intent, and leaves the rest uncertain', async (t) => {
  const f = await fixture(t);
  const find = f.engine.find.bind(f.engine);
  // While the sending command is still alive it may adopt, and never closes: its request may be in flight.
  f.engine.find = async () => [];
  const { runId, known, ambiguous } = await lostReply(f);
  const before = await saved(f, runId);
  const intent = present(before.resources[1]);
  assert.deepEqual([before.status, intent.state, intent.id], ['stopping', 'intent', undefined]);
  assert.deepEqual(removals(f.engine), [known]);

  // Objects that are not the intent's: an older generation, another store, and another object of this run.
  const own = marks(before, intent);
  const foreign = [
    { ...own, 'io.sandbox.generation': 'stale-generation' }, { ...own, 'io.sandbox.store': 'another-store' },
    { ...own, 'io.sandbox.object': 'another-object' }, {},
  ].map((labels, index) => ({ ...present(f.engine.objects.get(ambiguous)), kind: 'container' as const, id: 'foreign-' + index, labels }));
  for (const item of foreign) f.engine.objects.set(item.id, item);
  const untouched = () => {
    assert.deepEqual(removals(f.engine), [known]);
    assert.deepEqual([...f.engine.objects.keys()], [ambiguous, ...foreign.map(({ id }) => id)]);
  };
  const uncertain = async () => {
    const { issues } = await down(f, runId);
    assert.deepEqual(issues.map(({ code, name }) => [code, name]), [['CREATION_UNCERTAIN', objectName(before, intent)]]);
    assert.equal((await saved(f, runId)).resources[1]?.state, 'intent');
    untouched();
  };

  // Anything but one exact match is ambiguous: a failed lookup, a malformed reply, two objects with the
  // marks, an object whose marks differ, and an ID the journal already holds.
  const twin = { kind: 'container', id: 'twin', labels: { ...own } };
  for (const reply of [
    () => { throw new Error('lookup failed'); }, () => null, () => [f.engine.objects.get(ambiguous), twin],
    () => [foreign[0]], () => [{ id: '', labels: own }], () => [{ id: known, labels: own }],
  ]) {
    Object.assign(f.engine, { find: async () => reply() });
    await uncertain();
  }
  // A different engine is never asked.
  f.engine.find = find;
  f.engine.identity = 'fake:engine-two';
  const calls = f.engine.calls.length;
  assert.deepEqual((await down(f, runId)).issues.map(({ code }) => code), ['ENGINE_CHANGED', 'CREATION_UNCERTAIN']);
  assert.deepEqual(f.engine.calls.slice(calls), ['identify']);
  untouched();
  f.engine.identity = present(before.engine);

  // The lookup names one kind and the intent's four marks. Its one match is adopted, then removed by exact ID.
  const lookups: Parameters<FakeEngine['find']>[] = [];
  f.engine.find = (kind, labels) => { lookups.push([kind, labels]); return find(kind, labels); };
  const { record, issues } = await down(f, runId);
  assert.deepEqual(lookups, [['container', own]]);
  assert.deepEqual(issues, []);
  assert.equal(record.status, 'stopped');
  assert.deepEqual(record.resources.map(({ id, state }) => [id, state]), [[known, 'removed'], [ambiguous, 'removed']]);
  assert.deepEqual(removals(f.engine), [known, ambiguous]);
  assert.deepEqual([...f.engine.objects.keys()], foreign.map(({ id }) => id));

  // A later command closes an intent whose object does not exist. A run with no intent is never looked up.
  f.engine.find = async () => [];
  const second = await lostReply(f);
  f.engine.objects.delete(second.ambiguous);
  f.engine.find = find;
  const closed = await down(f, second.runId);
  assert.deepEqual([closed.issues, closed.record.status], [[], 'stopped']);
  assert.deepEqual(closed.record.resources.map(({ logical, state }) => [logical, state]), [['bridge', 'removed']]);
  const plain = await begin(f);
  const prior = f.engine.calls.length;
  assert.deepEqual((await down(f, plain.record.id)).issues, []);
  assert.ok(!f.engine.calls.slice(prior).some((call) => call?.[0] === 'find'));
  assert.deepEqual([...f.engine.objects.keys()], foreign.map(({ id }) => id));
});

// A run whose grant and journal name a provider instance of a test type. The registry reopens the same engine.
async function recordedRun(t: TestContext) {
  const f = await fixture(t, compose, false);
  await writeFile(join(f.tree, 'sandbox.yaml'), 'apiVersion: sandbox/v1alpha1\ninstance: {ttlSeconds: 5}\n');
  f.authority.providers = {
    runtime: { instance: 'fake-local', type: 'fake', version: '3.1.0', options: { socket: '/machine/fake.sock' } },
    processes: { instance: 'native', type: 'native', version: '0.0.1', options: {} },
  };
  const { reviewId } = await reviewTrust({ tree: f.tree }, f.authority);
  await enrollTrust({ tree: f.tree }, f.authority, reviewId);
  const opened: Parameters<RuntimeFactory['open']>[0][] = [];
  const registry = createRegistry<RuntimeFactory>('runtime', ['open']);
  registry.register({
    type: 'fake', workloads: 'container', capabilities: f.engine.capabilities(), locations: ['socket'],
    open(options) {
      opened.push(options);
      const engine = f.engine;
      const reject = (): never => assert.fail('unexpected operation during reconciliation');
      return {
        type: engine.type, capabilities: () => engine.capabilities(), identify: () => engine.identify(),
        inspect: engine.inspect.bind(engine), find: engine.find.bind(engine), remove: engine.remove.bind(engine),
        close: () => engine.close(), plan: reject, create: reject, start: reject, image: reject, state: reject,
        logs: reject, exec: reject,
      };
    },
  });
  registry.register(runtimeProviders.get('native'));
  const { record } = await begin(f);
  // Cleanup gets no engine, only the store, the tree path and the registry of provider types.
  const cleanup = { store: f.store, tree: f.tree, registry };
  return { f, record, opened, registry, cleanup };
}

void test('down and gc reopen the recorded provider from the journal alone, with no tree and no settings', async (t) => {
  const { f, record, opened, cleanup } = await recordedRun(t);
  const { downRun, collectRuns } = await import('../src/run/supervisor.ts');
  assert.deepEqual((await saved(f, record.id)).providers, f.authority.providers);
  assert.equal(record.engine, 'fake:engine-one');
  const expired = await begin(f);
  await rm(f.tree, { recursive: true });

  const result = await downRun({ ...cleanup, id: record.id });
  assert.deepEqual([result.issues, result.record.status], [[], 'stopped']);
  assert.deepEqual(opened, [{ socket: '/machine/fake.sock' }]);
  assert.deepEqual(removals(f.engine), [record.resources[0]?.id]);

  // gc does the same for each run it collects.
  const collected = await collectRuns({ ...cleanup, apply: true, clock: () => now + 6000 });
  assert.deepEqual(collected.candidates.map(({ id }) => id), [expired.record.id]);
  assert.deepEqual(collected.results.map(row => { assert.ok('record' in row); return [row.issues, row.record.status]; }), [[[], 'stopped']]);
  assert.equal(opened.length, 2);
  assert.equal(f.engine.objects.size, 0);
});

void test('a recorded engine that changed, moved off this machine or lost its type blocks removal and keeps the record', async (t) => {
  const { f, record, opened, cleanup } = await recordedRun(t);
  const { downRun, collectRuns } = await import('../src/run/supervisor.ts');
  const id = present(record.resources[0]?.id);
  const kept = async () => {
    assert.deepEqual(removals(f.engine), []);
    assert.ok(f.engine.objects.has(id));
    const journal = await saved(f, record.id);
    assert.deepEqual(journal.resources.map(({ state }) => state), ['recorded']);
    return journal;
  };

  // The socket now answers as a different engine.
  f.engine.identity = 'fake:engine-two';
  const changed = await downRun({ ...cleanup, id: record.id });
  assert.deepEqual(changed.issues.map(({ code }) => code), ['ENGINE_CHANGED']);
  assert.equal((await kept()).status, 'stopping');
  assert.deepEqual((await collectRuns({ ...cleanup, apply: true })).results.map(({ issues }) => issues.map(({ code }) => code)),
    [['ENGINE_CHANGED']]);
  await kept();
  f.engine.identity = present(record.engine);

  // The provider type is not installed any more.
  const empty = createRegistry<RuntimeFactory>('runtime', ['open']);
  await assert.rejects(downRun({ ...cleanup, registry: empty, id: record.id }), { code: 'PROVIDER_UNKNOWN' });
  const report = await collectRuns({ ...cleanup, registry: empty, apply: true });
  assert.deepEqual(report.results, [{ id: record.id, issues: [{ code: 'PROVIDER_UNKNOWN', message: 'Could not read or reconcile this run.' }] }]);

  // A record that names a remote engine is refused before anything is opened.
  const journal = await kept();
  const count = opened.length;
  for (const socket of ['tcp://192.0.2.7:2375', 'ssh://operator@example.invalid', 'example.invalid:2376']) {
    Object.assign(present(journal.providers?.runtime).options, { socket });
    await writeFile(join(f.store, record.id + '.json'), JSON.stringify(journal));
    await assert.rejects(downRun({ ...cleanup, id: record.id }), { code: 'PROVIDER_REMOTE' }, socket);
  }
  assert.equal(opened.length, count);
  Object.assign(present(journal.providers?.runtime).options, { socket: '/machine/fake.sock' });
  await writeFile(join(f.store, record.id + '.json'), JSON.stringify(journal));
  await kept();

  // An engine the caller names, as `--docker-socket` does, is used in place of the recorded one. Its
  // identity is still checked.
  const other = Object.assign(new FakeEngine(), { identity: 'fake:engine-three' });
  assert.deepEqual((await downRun({ ...cleanup, engine: other, id: record.id })).issues.map(({ code }) => code), ['ENGINE_CHANGED']);
  assert.deepEqual((await downRun({ ...cleanup, engine: f.engine, id: record.id })).issues, []);
  assert.equal(opened.length, count);
  assert.deepEqual(removals(f.engine), [id]);
});

void test('the run store refuses a malformed provider record and still loads a record without one', async (t) => {
  const { f, record } = await recordedRun(t);
  const { openRunStore } = await import('../src/run/store.ts');
  const store = await openRunStore(f.store);
  const journal = await saved(f, record.id);
  const { providers, ...old } = journal;
  await store.save(old);
  assert.equal((await store.read(record.id)).providers, undefined);
  const runtime = present(providers?.runtime);
  for (const broken of [
    [], { runtime: null }, { other: runtime }, { runtime: { ...runtime, instance: '' } }, { runtime: { ...runtime, type: 'Bad Type' } },
    { runtime: { ...runtime, version: 3 } }, { runtime: { ...runtime, options: null } },
    { runtime: { ...runtime, options: { socket: { path: '/x' } } } },
  ]) {
    await assert.rejects(async () => store.save(Object.assign({ ...journal }, { providers: broken })), { code: 'RUN_RECORD_INVALID' },
      JSON.stringify(broken));
  }
  await store.save({ ...journal, providers: { runtime: { ...runtime, version: null } } });
});

// A daemon that holds one network. It answers the few Docker API calls that cleanup makes.
async function fakeDaemon(t: TestContext, network: {Id: string; Labels: Record<string, string>}) {
  const base = await mkdtemp(join(tmpdir(), 'wb-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const socket = join(base, 's');
  const daemon = { socket, id: 'daemon-one', requests: new Array<string>(), present: true };
  const server = createServer((request, response) => {
    request.resume();
    const path = decodeURIComponent(present(request.url));
    daemon.requests.push(request.method + ' ' + path);
    const reply = (status: number, body?: object) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (path === '/v1.48/info') {
      return reply(200, { OSType: 'linux', ServerVersion: '28.0.0', OperatingSystem: 'Docker Desktop', ID: daemon.id });
    }
    if (path !== '/v1.48/networks/' + network.Id || !daemon.present) return reply(404, { message: 'absent' });
    if (request.method === 'DELETE') daemon.present = false;
    return request.method === 'DELETE' ? reply(204) : reply(200, network);
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return daemon;
}

const sbx = (f: Fixture, args: string[], env: NodeJS.ProcessEnv = {}) => new Promise<Reply>((resolve) => {
  execFile(process.execPath, [launcher, ...args, '--run-store', f.store, '--json'],
    { cwd: f.base, env: { XDG_CONFIG_HOME: join(f.base, 'no-settings'), ...env }, encoding: 'utf8', timeout: 20_000 },
    (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }));
});

void test('CLI down and gc clean up from the journal: a record from before this change and a record that names its engine', async (t) => {
  const f = await fixture(t, '', false);
  const run = { id: '11111111-1111-4111-8111-111111111111', storeId: '22222222-2222-4222-8222-222222222222',
    generation: '33333333-3333-4333-8333-333333333333' };
  const resource = { kind: 'network', logical: 'bridge', token: '44444444-4444-4444-8444-444444444444', state: 'recorded',
    name: 'workbench-run-11111111-1111-4111-8111-111111111111-44444444-4444-4444-8444-444444444444', id: 'ab'.repeat(32) };
  const daemon = await fakeDaemon(t, { Id: resource.id, Labels: marks(run, resource) });
  // The tree of the run is gone, and this machine has no settings file.
  const tree = join(f.base, 'removed-checkout');
  // The record as it was written before providers were journaled, field for field.
  const old = {
    version: 1, id: run.id, storeId: run.storeId, generation: run.generation, tree, revision: null, createdAt: now,
    expiresAt: null, expireWhenTreeVanishes: false, status: 'unknown', engine: 'docker:daemon-one',
    resources: [resource], processes: [],
  };
  const write = async (record: object) => {
    await writeFile(join(f.store, '.store.json'), JSON.stringify({ version: 1, id: run.storeId, directory: await ownedDirectory(f.store, 'RUN_STORE') }),
      { mode: 0o600 });
    await writeFile(join(f.store, run.id + '.json'), JSON.stringify(record), { mode: 0o600 });
    await writeFile(join(f.store, run.id + '.lock'), '', { mode: 0o600 });
    daemon.present = true;
    daemon.requests.length = 0;
  };
  const removed = () => daemon.requests.filter((line) => line.startsWith('DELETE'));
  const down = (args: string[] = [], env: NodeJS.ProcessEnv = {}) => sbx(f, ['down', run.id, '--tree', tree, ...args], env);

  // An old record names no provider. With no settings it has no engine, and it stays.
  await write(old);
  const stranded = await down();
  assert.equal(stranded.status, 1, stranded.stderr);
  assert.deepEqual(listField(json(stranded.stdout), 'issues').map(item => field(item, 'code')), ['ENGINE_UNAVAILABLE']);
  assert.deepEqual(daemon.requests, []);
  // `--docker-socket` names the engine, as before.
  const flagged = await down(['--docker-socket', daemon.socket]);
  assert.equal(flagged.status, 0, flagged.stderr);
  assert.deepEqual(listField(json(flagged.stdout), 'record', 'resources').map(item => field(item, 'state')), ['removed']);
  assert.deepEqual(removed(), ['DELETE /v1.48/networks/' + resource.id]);
  // So does a machine setting, which an old record falls back to.
  await write(old);
  await mkdir(join(f.base, 'settings', 'sbx'), { recursive: true });
  await writeFile(join(f.base, 'settings', 'sbx', 'config.yaml'),
    `apiVersion: sbx.config/v1alpha1\nproviders:\n  here: {type: docker, socket: ${daemon.socket}}\nbindings:\n  runtime: here\n`);
  const settled = await down([], { XDG_CONFIG_HOME: join(f.base, 'settings') });
  assert.equal(settled.status, 0, settled.stderr);
  assert.equal(removed().length, 1);

  // A new record names its engine. No flag, no settings and no tree are needed.
  const recorded = { ...old, providers: {
    runtime: { instance: 'docker-local', type: 'docker', version: '0.1.0-alpha.0', options: { socket: daemon.socket } },
    processes: { instance: 'native', type: 'native', version: '0.1.0-alpha.0', options: {} },
  } };
  await write(recorded);
  daemon.id = 'daemon-two';
  const changed = await down();
  assert.equal(changed.status, 1, changed.stderr);
  assert.deepEqual(listField(json(changed.stdout), 'issues').map(item => field(item, 'code')), ['ENGINE_CHANGED']);
  assert.deepEqual(daemon.requests, ['GET /v1.48/info']);
  daemon.id = 'daemon-one';
  // Today's bindings point elsewhere. The journal still decides.
  await writeFile(join(f.base, 'settings', 'sbx', 'config.yaml'),
    'apiVersion: sbx.config/v1alpha1\nproviders:\n  away: {type: docker, socket: /nonexistent/sbx.sock}\nbindings:\n  runtime: away\n');
  const collected = await sbx(f, ['gc', '--tree', tree, '--apply'], { XDG_CONFIG_HOME: join(f.base, 'settings') });
  assert.equal(collected.status, 0, collected.stderr);
  assert.deepEqual(listField(json(collected.stdout), 'results').map(item => [field(item, 'issues'), field(item, 'record', 'status')]), [[[], 'stopped']]);
  assert.deepEqual(removed(), ['DELETE /v1.48/networks/' + resource.id]);

  await write(recorded);
  const journaled = await down();
  assert.equal(journaled.status, 0, journaled.stderr);
  assert.deepEqual(listField(json(journaled.stdout), 'record', 'resources').map(item => field(item, 'state')), ['removed']);
  assert.deepEqual(removed(), ['DELETE /v1.48/networks/' + resource.id]);
});

void test('a record journaled before engines planned intents still cleans up, by exact ID and by marks', async (t) => {
  const f = await fixture(t, '', false);
  const run = { id: '11111111-1111-4111-8111-111111111111', storeId: '22222222-2222-4222-8222-222222222222',
    generation: '33333333-3333-4333-8333-333333333333' };
  const token = (digit: string) => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
  const named = (resource: { token: string; id?: string; stamp?: string; kind: FakeObject['kind']; logical: string; state: string }) => ({ ...resource, name: `workbench-run-${run.id}-${resource.token}` });
  // The record as the previous launcher wrote it, field for field: no intent, and a network called "bridge".
  const old = {
    version: 1, id: run.id, storeId: run.storeId, generation: run.generation, tree: f.tree, revision: null, createdAt: now,
    expiresAt: null, expireWhenTreeVanishes: false, status: 'unknown', engine: 'fake:engine-one',
    resources: [
      named({ kind: 'network', logical: 'bridge', token: token('4'), state: 'recorded', id: 'ab'.repeat(32) }),
      named({ kind: 'volume', logical: 'paper', token: token('5'), state: 'recorded', id: 'cd'.repeat(32), stamp: '2026-01-01T00:00:00Z' }),
      named({ kind: 'container', logical: 'lamp', token: token('6'), state: 'recorded', id: 'ef'.repeat(32) }),
      // A create whose reply never arrived, journaled in the old shape.
      named({ kind: 'container', logical: 'moth', token: token('7'), state: 'intent' }),
    ],
    processes: [],
  };
  await writeFile(join(f.store, '.store.json'),
    JSON.stringify({ version: 1, id: run.storeId, directory: await ownedDirectory(f.store, 'RUN_STORE') }), { mode: 0o600 });
  await writeFile(join(f.store, run.id + '.json'), JSON.stringify(old), { mode: 0o600 });
  await writeFile(join(f.store, run.id + '.lock'), '', { mode: 0o600 });
  const lost = '12'.repeat(32);
  for (const { kind, id = lost, stamp, ...resource } of old.resources) {
    f.engine.objects.set(id, { ...recovered({ kind, id, labels: marks(run, resource) }), kind, ...(stamp && { stamp }), running: kind === 'container', active: kind === 'container' });
  }
  const foreign = { kind: 'container', id: '99'.repeat(32), labels: { ...marks(run, { token: token('8') }) } };
  f.engine.objects.set(foreign.id, recovered(foreign));

  const { record, issues } = await down(f, run.id);
  assert.deepEqual(issues, []);
  assert.equal(record.status, 'stopped');
  assert.deepEqual(record.resources.map(({ id, state, intent }) => [id, state, intent]),
    [...old.resources.slice(0, 3).map(({ id }) => [id, 'removed', undefined]), [lost, 'removed', undefined]]);
  // The lost create is adopted from its marks and removed first. The rest go in reverse, each by exact ID.
  assert.deepEqual(removals(f.engine), [lost, ...old.resources.slice(0, 3).map(({ id }) => id).toReversed()]);
  assert.deepEqual([...f.engine.objects.keys()], [foreign.id]);
  assert.deepEqual(f.engine.calls.filter((call) => call?.[0] === 'find'), [['find', 'container']]);
  assert.ok(!f.engine.calls.includes('plan'));
});

void test('the Docker backend finds by label and checks every mark of each result itself', async (t) => {
  const { dockerBackend } = await import('../src/run/docker.ts');
  const base = await mkdtemp(join(tmpdir(), 'wb-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const socket = join(base, 's');
  const own = { 'io.sandbox.store': 'store', 'io.sandbox.run': 'run', 'io.sandbox.generation': 'generation', 'io.sandbox.object': 'object' };
  const [exact, loose] = ['a'.repeat(64), 'b'.repeat(64)];
  const volume = 'workbench-run-11111111-1111-4111-8111-111111111111-44444444-4444-4444-8444-444444444444';
  // The daemon's filter is not trusted: each reply also holds an object with one differing mark.
  const other = { ...own, 'io.sandbox.generation': 'older' };
  const replies = {
    containers: [{ Id: exact, Labels: { ...own, extra: 'kept' } }, { Id: loose, Labels: other }],
    networks: [{ Id: loose, Labels: other }, { Id: exact, Labels: own }],
    volumes: { Volumes: [{ Name: volume, CreatedAt: '2026-01-01T00:00:00Z', Labels: own }, { Name: volume, Labels: other }] },
  };
  const seen: (string | Data | undefined)[][] = [];
  const server = createServer((request, response) => {
    request.resume();
    const url = new URL(present(request.url), 'http://daemon.invalid');
    seen.push([request.method, url.pathname, url.searchParams.get('all'), json(present(url.searchParams.get('filters')))]);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(Object.entries(replies).find(([key]) => key === url.pathname.split('/')[2])?.[1]));
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const engine = dockerBackend(socket);
  t.after(() => engine.close());
  const label = Object.entries(own).map(([key, value]) => `${key}=${value}`);

  assert.deepEqual(await engine.find('container', own), [{ id: exact, labels: { ...own, extra: 'kept' } }]);
  assert.deepEqual(await engine.find('network', own), [{ id: exact, labels: own }]);
  assert.deepEqual(await engine.find('volume', own), [{ id: volume, stamp: '2026-01-01T00:00:00Z', labels: own }]);
  assert.deepEqual(seen, [
    ['GET', '/v1.48/containers/json', '1', { label }], ['GET', '/v1.48/networks', null, { label }],
    ['GET', '/v1.48/volumes', null, { label }],
  ]);
  // A lookup always names marks and a known kind, and an ID that is not exact is not returned.
  await assert.rejects(engine.find('container', {}), { code: 'ENGINE_RESPONSE' });
  const invalidKind: unknown = Reflect.apply(engine.find, engine, ['image', own]);
  assert.ok(invalidKind instanceof Promise);
  await assert.rejects(invalidKind, { code: 'ENGINE_RESPONSE' });
  replies.networks = [{ Id: 'short', Labels: own }];
  await assert.rejects(engine.find('network', own), { code: 'ENGINE_RESPONSE' });
  assert.equal(seen.length, 4);
});
