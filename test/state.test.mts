import { newIdentity } from '../src/domain/identity.ts';
import { EventEmitter } from 'node:events';
import type { TestContext } from 'node:test';
import type { RunStatus } from '../src/run/journal.ts';
import type { RunEvent } from '../src/run/events.ts';
import type { ResourceRequest, Observation } from '../src/run/docker-contracts.ts';
import { json, objectField, present } from './json.mts';

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Managed = Parameters<typeof runWorkloads<ResourceRequest>>[2];
type Ready = Parameters<NonNullable<Managed['onReady']>>[0];
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRun } from '../src/run/checks.ts';
import { createEvents, runEmitter } from '../src/run/events.ts';
import { openEventLog } from '../src/run/logs.ts';
import { listRuns, runWorkloads } from '../src/run/runtime.ts';
import { canTransition, enter, transition, transitions } from '../src/run/state.ts';
import { openRunStore, states } from '../src/run/store.ts';
import { downRun } from '../src/run/supervisor.ts';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const ref = (name: string) => '$' + '{identities.lark.' + name + '}';

async function fixture(t: TestContext, data: object) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'workbench-state-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const tree = join(base, 'tree');
  const store = join(base, 'runs');
  const authority = { launcher, grantStore: join(base, 'grants'), executableDirs: [dirname(process.execPath)] };
  await Promise.all([tree, store, authority.grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({ apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' }, ...data }));
  const { reviewId } = await reviewTrust({ tree }, authority);
  await enrollTrust({ tree }, authority, reviewId);
  return { tree, store, authority };
}

async function start(f: Fixture, extra: Omit<Managed,"store">) {
  const ready = Promise.withResolvers<Ready>();
  const stop = new AbortController();
  const running = runWorkloads({ tree: f.tree }, f.authority, { ...f, ...extra, signal: stop.signal, onReady: ready.resolve });
  void running.catch(() => {});
  const result = await Promise.race([ready.promise, running.then(() => assert.fail('Run stopped before readiness.'))]);
  return { result, stop: () => { stop.abort(); return running; } };
}

const recorded = async (f: Fixture, id: string) => (await readFile(join(f.store, id + '.events.jsonl'), 'utf8')).trimEnd().split('\n')
  .map((line) => objectField(json(line)));
const moves = (events: readonly (RunEvent | ReturnType<typeof objectField>)[]) => events.filter(({ type }) => type === 'status').map(({ from, to }) => [from, to]);

void test('the transition table allows what a run does and refuses a return from a final state', () => {
  assert.deepEqual(Object.keys(transitions).sort(), [...states].sort());
  assert.ok(Object.values(transitions).flat().every((state) => states.includes(state)));
  const input = new EventEmitter();
  input.on("transition",transition);
  for (const [from, to] of [
    ['starting', 'starting'], ['starting', 'ready'], ['starting', 'degraded'], ['starting', 'unknown'], ['starting', 'failed'],
    ['ready', 'ready'], ['ready', 'degraded'], ['ready', 'unknown'], ['ready', 'failed'],
    ['degraded', 'ready'], ['degraded', 'degraded'], ['degraded', 'unknown'], ['degraded', 'failed'],
    ['unknown', 'ready'], ['unknown', 'degraded'], ['unknown', 'unknown'], ['unknown', 'failed'],
    ['stopping', 'stopping'], ['stopping', 'stopped'], ['stopping', 'failed'],
  ] as const) assert.equal(transition(from, to), to);
  // Cleanup starts from every state that still has something to clean up.
  for (const from of states.filter((state) => state !== 'stopped')) assert.ok(canTransition(from, 'stopping'), from);
  for (const [from, to] of [
    ['stopped', 'ready'], ['stopped', 'stopping'], ['stopped', 'stopped'], ['stopped', 'failed'],
    ['failed', 'ready'], ['failed', 'degraded'], ['failed', 'starting'], ['failed', 'stopped'], ['failed', 'failed'],
    ['ready', 'starting'], ['ready', 'stopped'], ['starting', 'stopped'], ['stopping', 'ready'], ['stopping', 'starting'],
    ['ready', 'paused'], ['paused', 'ready'], [undefined, 'ready'], ['constructor', 'ready'],
  ] as const) assert.throws(() => input.emit("transition",from,to), { code: 'RUN_STATE' }, `${from} to ${to}`);
  const record: {status: RunStatus} = { status: 'ready' };
  assert.equal(enter(record, 'stopping').status, 'stopping');
  assert.throws(() => enter(record, 'ready'), { code: 'RUN_STATE', from: 'stopping', to: 'ready' });
  assert.equal(record.status, 'stopping');
});

void test('a subscriber that throws or rejects does not stop delivery, and events stay small', async () => {
  const events = createEvents();
  const seen: RunEvent[] = [];
  events.subscribe(() => { throw new Error('observer failed'); });
  events.subscribe(async () => { throw new Error('observer rejected'); });
  const unsubscribe = events.subscribe((event) => { seen.push(event); });
  const identity = {id:newIdentity('run'),generation:newIdentity('generation')};
  const emit = runEmitter(events, identity, () => Date.UTC(2026, 0, 1));
  emit('status', { from: 'starting', to: 'ready', reason: 'x'.repeat(500), run: 'forged', nested: { a: { b: { c: { d: 1 } } } },
    absent: undefined, call: () => {} });
  new EventEmitter().on('event',emit).emit('event','unlisted', {});
  runEmitter(events, identity, () => NaN)('status', {});
  await new Promise(setImmediate);
  unsubscribe();
  emit('status', {});
  assert.deepEqual(seen, [{
    at: '2026-01-01T00:00:00.000Z', run: identity.id, generation: identity.generation, type: 'status',
    from: 'starting', to: 'ready', reason: 'x'.repeat(128), nested: { a: {} },
  }]);
});

void test('the event log stops at its limit with one closing line and is not extended afterwards', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'workbench-events-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const path = join(base, 'run.events.jsonl');
  const event: RunEvent = { at: 'now', run: 'run', generation: 'generation', type: 'job', job: 'j'.repeat(120) };
  const log = openEventLog(path);
  assert.ok(log);
  for (let i = 0; i < 3_000; i++) log.append(event);
  log.close();
  log.append(event);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const read = async () => (await readFile(path, 'utf8')).trimEnd().split('\n').map((line) => objectField(json(line)));
  const lines = await read();
  assert.ok((await stat(path)).size <= 256 * 1024);
  assert.ok(lines.length > 1_000 && lines.length < 3_000);
  assert.deepEqual(lines.at(-1), { at: 'now', run: 'run', generation: 'generation', type: 'truncated' });
  assert.equal(lines.filter(({ type }) => type === 'truncated').length, 1);
  const resumed = openEventLog(path, false);
  assert.ok(resumed);
  resumed.append(event);
  resumed.close();
  assert.equal((await read()).length, lines.length);
  assert.equal(openEventLog(join(base, 'absent.events.jsonl'), false), null);
  assert.throws(() => openEventLog(path), { code: 'EEXIST' });
});

void test('a managed run reports its states, jobs and checks to a subscriber and a private file without secrets', async (t) => {
  const show = 'if (!process.env.PASS) process.exit(3); console.log(process.env.PASS);';
  const environment = { PASS: ref('password'), MAIL: ref('email') };
  const f = await fixture(t, {
    identities: { lark: {} },
    jobs: { login: { stage: 'beforeReady', argv: [process.execPath, '-e', show], environment } },
    checks: { login: { argv: [process.execPath, '-e', show], environment, authenticated: true } },
  });
  const events = createEvents();
  const seen: RunEvent[] = [];
  events.subscribe(() => { throw new Error('observer failed'); });
  events.subscribe((event) => { seen.push(event); });
  const run = await start(f, { events, pollMs: 40 });
  const { id, generation } = run.result;
  let login;
  try {
    const store = await openRunStore(f.store);
    login = present((await store.readIdentities(id))['lark']);
    assert.ok(present(login.password).length >= 32);
    assert.equal((await checkRun({ ...f, id })).checks[0]?.status, 'passed');
    assert.deepEqual(await store.ids(), [id]);
    assert.deepEqual((await listRuns(f)).pending, []);
    // Polls that confirm the same state add no status events.
    await new Promise((resolve) => setTimeout(resolve, 200));
  } finally {
    const { record, issues } = await run.stop();
    assert.deepEqual(issues, []);
    assert.equal(record.status, 'stopped');
  }
  assert.deepEqual(moves(seen), [[null, 'starting'], ['starting', 'ready'], ['ready', 'stopping'], ['stopping', 'stopped']]);
  const path = join(f.store, id + '.events.jsonl');
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(await recorded(f, id), seen);
  for (const event of seen) {
    assert.equal(event.run, id);
    assert.equal(event.generation, generation);
    assert.equal(new Date(event.at).toISOString(), event.at);
  }
  const brief = seen.filter(({ type }) => type !== 'status').map(({ at, run, generation, ...rest }) => rest);
  assert.deepEqual(brief, [
    { type: 'job', job: 'login', phase: 'start' },
    { type: 'job', job: 'login', phase: 'finish', status: 'succeeded', exitCode: 0, code: null },
    { type: 'check', checks: [{ id: 'login', status: 'passed' }] },
  ]);
  const text = await readFile(path, 'utf8');
  for (const secret of [present(login.password), present(login.email), f.tree]) assert.ok(!text.includes(secret));
  assert.deepEqual((await listRuns(f)).pending, []);
});

void test('ls lists a run with unfinished cleanup as pending until down completes it in the same event log', async (t) => {
  const f = await fixture(t, { services: { lamp: { run: 'container', workload: { image: 'busybox:1.37' } } } });
  const objects = new Map<string, Observation>();
  let refuse = true;
  const engine: NonNullable<Managed['engine']> = {
    type: 'fake',
    exec: async () => assert.fail('unexpected exec'),
    logs: async () => '',
    state: async () => ({running:true,exitCode:0}),
    identify: async () => 'fictional-engine',
    image: async () => ({ id: 'fictional-image', volumes: [] }),
    plan: async (requests) => requests,
    async create({ kind, marks: labels }) {
      const id = kind + '-identity';
      objects.set(id, { id, labels, running: kind === 'workload' });
      return { id };
    },
    inspect: async (_kind, id) => objects.get(id) ?? null,
    start: async () => [],
    async remove(_kind, id) {
      if (refuse) throw new Error('The engine refused.');
      objects.delete(id);
    },
  };
  const run = await start(f, { engine });
  const { id } = run.result;
  const { record, issues } = await run.stop();
  assert.equal(record.status, 'stopping');
  assert.ok(issues.length && issues.every(({ code }) => code === 'REMOVE_FAILED'));
  const listed = await listRuns(f);
  assert.deepEqual(listed.pending, [id]);
  assert.deepEqual(listed.runs.map(({ id, status }) => [id, status]), [[id, 'stopping']]);
  assert.deepEqual((await recorded(f, id)).filter(({ type }) => type === 'status').at(-1),
    { ...(await recorded(f, id)).at(-1), type: 'status', from: 'stopping', to: 'stopping', reason: 'REMOVE_FAILED' });

  refuse = false;
  assert.deepEqual((await downRun({ store: f.store, tree: f.tree, id, engine })).issues, []);
  assert.equal(objects.size, 0);
  assert.deepEqual((await listRuns(f)).pending, []);
  assert.deepEqual(moves(await recorded(f, id)), [
    [null, 'starting'], ['starting', 'ready'], ['ready', 'stopping'], ['stopping', 'stopping'], ['stopping', 'stopped'],
  ]);
  // A stopped record is final. Another pass changes neither the journal nor the event log.
  const before = await readFile(join(f.store, id + '.events.jsonl'), 'utf8');
  assert.equal((await downRun({ store: f.store, tree: f.tree, id, engine })).record.status, 'stopped');
  assert.equal(await readFile(join(f.store, id + '.events.jsonl'), 'utf8'), before);
});

void test('log redaction chooses the longest matching value across chunk boundaries', async () => {
  const { redactLogStream } = await import('../src/run/logs.ts');
  const chunks: Buffer[] = [];
  const write = redactLogStream((chunk) => chunks.push(chunk), ['', 'sample', 'sample-secret']);
  write(Buffer.from('start sample'));
  write(Buffer.from('-secret end'));
  assert.ok(write.flush);
  write.flush();
  assert.equal(Buffer.concat(chunks).toString(), 'start [redacted] end');
});
