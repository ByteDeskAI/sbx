import type { TestContext } from 'node:test';
import type { Socket } from 'node:net';
import type { Data } from '../src/compose/yaml.ts';
import { field, json, objectField, present, textField } from './json.mts';

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Started = Awaited<ReturnType<typeof start>>;
type Ready = Parameters<NonNullable<Parameters<typeof runWorkloads>[2]['onReady']>>[0];
type Entry = ReturnType<typeof objectField>;
interface Address {key: string; port: number}
interface Extras {key?: string; nonce?: string; proves?: string; body?: Buffer}
interface Reply {status?: number; body?: Data; error?: unknown}
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { commands, dispatch } from '../src/commands/index.ts';
import { checkRun } from '../src/run/checks.ts';
import { callControl } from '../src/run/control.ts';
import { runWorkloads } from '../src/run/runtime.ts';
import { readRunStatus, watchRunEvents } from '../src/run/status.ts';
import { openRunStore } from '../src/run/store.ts';
import { downRun } from '../src/run/supervisor.ts';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const ref = (name: string) => '$' + '{identities.lark.' + name + '}';
const show = 'if (!process.env.PASS) process.exit(3); console.log(process.env.PASS);';
const environment = { PASS: ref('password'), MAIL: ref('email') };
const login = {
  identities: { lark: {} },
  jobs: { login: { stage: 'beforeReady', argv: [process.execPath, '-e', show], environment } },
  checks: { login: { argv: [process.execPath, '-e', show], environment, authenticated: true } },
};
const finished = [[null, 'starting'], ['starting', 'ready'], ['ready', 'stopping'], ['stopping', 'stopped']];

async function fixture(t: TestContext, data = login) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'workbench-control-')));
  const stops: (() => Promise<unknown>)[] = [];
  // A supervisor the test left running is stopped before its store is removed.
  t.after(async () => {
    for (const stop of stops) await stop();
    await rm(base, { recursive: true, force: true });
  });
  const tree = join(base, 'tree');
  const store = join(base, 'runs');
  const authority = { launcher, grantStore: join(base, 'grants'), executableDirs: [dirname(process.execPath)] };
  await Promise.all([tree, store, authority.grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  const manifest = { apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' }, ...data };
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(manifest));
  const { reviewId } = await reviewTrust({ tree }, authority);
  await enrollTrust({ tree }, authority, reviewId);
  return { tree, store, authority, stops };
}

// Starts a supervisor in this process.
async function start(f: Fixture) {
  const ready = Promise.withResolvers<Ready>();
  const stop = new AbortController();
  const runtime = { store: f.store, tree: f.tree, pollMs: 40, signal: stop.signal, onReady: ready.resolve };
  const running = runWorkloads({ tree: f.tree }, f.authority, runtime);
  void running.catch(() => {});
  f.stops.push(() => { stop.abort(); return running.catch(() => {}); });
  const result = await Promise.race([ready.promise, running.then(() => assert.fail('Run stopped before readiness.'))]);
  return { ...result, running, control: join(f.store, result.id + '.work', 'check-control.json') };
}

const exists = (path: string) => stat(path).then(() => true, () => false);
const lines = (text: string) => text.trimEnd().split('\n').map((line) => objectField(json(line)));
const moves = (events: Entry[]) => events.filter(({ type }) => type === 'status').map(({ from, to }) => [from, to]);
const recorded = async (f: Fixture, id: string) => lines(await readFile(join(f.store, id + '.events.jsonl'), 'utf8'));
const sign = (key: string, data: string) => createHmac('sha256', Buffer.from(key, 'hex')).update(data).digest('hex');

// Sends one request as written, without the client's own validation. Resolves to the reply or the error.
function raw(info: Address, type: string, { key = info.key, nonce = Date.now() + '.' + randomUUID(), proves = nonce + '\n' + type, body }: Extras = {}): Promise<Reply> {
  return new Promise((resolve) => {
    const req = request({
      hostname: '127.0.0.1', port: info.port, path: '/' + type, method: 'POST', agent: false,
      headers: { 'x-sbx-check-nonce': nonce, 'x-sbx-check-proof': sign(key, 'request\n' + proves),
        ...(body && { 'content-length': body.length }) },
      signal: AbortSignal.timeout(10_000),
    }, async (res) => {
      let text = '';
      try {
        for await (const chunk of res.setEncoding('utf8')) text += chunk;
        resolve({ status: present(res.statusCode), body: text && json(text) });
      } catch (error) {
        resolve({ error });
      }
    });
    req.on('error', (error) => resolve({ error }));
    req.end(body);
  });
}

async function dispatched(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const exitCode = await dispatch(commands, argv, { launcher, out: (line) => out.push(line), err: (line) => err.push(line) });
  return { exitCode, out, error: err.length ? objectField(json(present(err[0])), 'error') : undefined };
}

void test('a live supervisor answers status without secrets and refuses what it cannot authenticate', async (t) => {
  const f = await fixture(t);
  const run = await start(f);
  const { id, generation } = run;
  const store = await openRunStore(f.store);
  const record = await store.read(id);
  const secret = present((await store.readIdentities(id))['lark']);
  assert.ok(secret.password && secret.email);
  assert.ok(secret.password.length >= 32);

  const status = await readRunStatus({ ...f, id });
  assert.deepEqual([status.version, status.id, status.live, status.run.id, status.run.status], [1, id, true, id, 'ready']);
  assert.ok(status.supervisor);
  assert.deepEqual(Object.keys(status.supervisor).sort(),
    ['buildGeneration', 'generation', 'jobs', 'observedAt', 'reason', 'state', 'workloads']);
  assert.deepEqual({ ...objectField(status.supervisor), observedAt: 0 }, {
    state: 'ready', reason: null, generation, observedAt: 0, buildGeneration: 0, jobs: field(json(JSON.stringify(status.run)),'jobs'), workloads: {},
  });
  assert.equal(field(status.supervisor,'jobs','login','status'), 'succeeded');
  const printed = await dispatched('status', id, '--run-store', f.store, '--tree', f.tree);
  assert.equal(printed.exitCode, 0);
  assert.equal(field(json(printed.out.join('\n')), 'live'), true);
  assert.equal(field(json(present((await dispatched('status', '--run-store', f.store, '--tree', f.tree)).out[0])), 'id'), id);
  for (const text of [JSON.stringify(status), ...printed.out]) {
    for (const value of [secret.password, secret.email]) assert.ok(!text.includes(value));
  }

  const data = json(await readFile(run.control, 'utf8'));
  const port = field(data,'port');
  assert.ok(typeof port === 'number');
  const info = {port,key:textField(data,'key')};
  assert.equal((await stat(run.control)).mode & 0o777, 0o600);
  const answered = await raw(info, 'status');
  assert.equal(answered.status, 200);
  assert.deepEqual([field(present(answered.body),'id'), field(present(answered.body),'generation'), field(present(answered.body),'status','state')], [id, generation, 'ready']);
  // An authenticated request of a type the supervisor does not serve gets a coded refusal.
  assert.deepEqual(await raw(info, 'restart'), { status: 400, body: { code: 'CONTROL_REQUEST' } });
  assert.deepEqual(await callControl(store, record, 'restart', 5_000), { statusCode: 400, result: { code: 'CONTROL_REQUEST' } });
  const nonce = Date.now() + '.' + randomUUID();
  assert.equal((await raw(info, 'status', { nonce })).status, 200);
  assert.deepEqual(await raw(info, 'status', { nonce }), { status: 409, body: { code: 'CONTROL_BUSY' } });
  // Everything else is refused without a body: a wrong key, a proof made for another request, a stale
  // nonce, an unsigned request, and a request that carries a body.
  const refused = { status: 404, body: '' };
  assert.deepEqual(await raw(info, 'status', { key: 'a'.repeat(64) }), refused);
  assert.deepEqual(await raw(info, 'drain', { key: 'a'.repeat(64) }), refused);
  assert.deepEqual(await raw(info, 'drain', { proves: nonce }), refused);
  assert.deepEqual(await raw(info, 'drain', { proves: nonce + '\nstatus' }), refused);
  assert.deepEqual(await raw(info, 'status', { nonce: (Date.now() - 60_000) + '.' + randomUUID() }), refused);
  assert.deepEqual(await raw(info, 'STATUS/../drain'), refused);
  const oversized = await raw(info, 'drain', { body: Buffer.alloc(2 * 1024 * 1024, 'x') });
  assert.ok(oversized.error || oversized.status === 404, JSON.stringify(oversized));
  assert.equal((await fetch(`http://127.0.0.1:${info.port}/status`, { method: 'POST' })).status, 404);

  // None of the refusals stopped the run, and checks still use the same endpoint.
  assert.equal((await checkRun({ ...f, id })).checks[0]?.status, 'passed');
  assert.equal(field(present((await readRunStatus({ ...f, id })).supervisor),'state'), 'ready');
  assert.equal(await exists(join(f.store, id + '.stop')), false);
});

void test('down drains a live supervisor through the endpoint and status --watch follows the run to its end', async (t) => {
  const f = await fixture(t);
  const run = await start(f);
  const { id } = run;
  const seen: string[] = [];
  const watching = watchRunEvents({ ...f, id, pollMs: 20, write: (line) => seen.push(line) });
  const { record, issues } = await downRun({ store: f.store, tree: f.tree, id });
  assert.deepEqual(issues, []);
  assert.equal(record.status, 'stopped');
  assert.equal((await run.running).record.status, 'stopped');
  // The supervisor accepted the request, so no stop file was needed.
  assert.equal(await exists(join(f.store, id + '.stop')), false);
  await watching;
  const events = seen.map((line) => objectField(json(line)));
  assert.ok(seen.every((line) => !line.includes('\n')));
  assert.deepEqual(moves(events), finished);
  assert.deepEqual(events, await recorded(f, id));

  // A run that has already ended prints its history and returns.
  const again = await dispatched('status', id, '--watch', '--run-store', f.store, '--tree', f.tree);
  assert.deepEqual([again.exitCode, again.error], [0, undefined]);
  assert.deepEqual(again.out, seen);
  const stored = await readRunStatus({ ...f, id });
  assert.deepEqual([stored.live, stored.run.status, stored.supervisor], [false, 'stopped', undefined]);
  assert.equal((await dispatched('status', '--run-store', f.store, '--tree', f.tree)).error?.['code'], 'RUN_NOT_FOUND');

  // The events file is read only as a private regular file, and never through a link.
  const path = join(f.store, id + '.events.jsonl');
  const watch = () => watchRunEvents({ ...f, id, write: () => assert.fail('Nothing may be read.') });
  await chmod(path, 0o644);
  await assert.rejects(watch(), { code: 'RUN_LOG_INVALID' });
  await chmod(path, 0o600);
  await rename(path, path + '.kept');
  await assert.rejects(watch(), { code: 'RUN_EVENTS_UNAVAILABLE' });
  await symlink(path + '.kept', path);
  await assert.rejects(watch(), { code: 'RUN_LOG_INVALID' });
});

void test('status --watch stops at the size limit of an event log, skips a broken line and ends on its signal', async (t) => {
  const f = await fixture(t);
  const run = await start(f);
  const { id } = run;
  const stop = new AbortController();
  const seen: Entry[] = [];
  const write = (line: string) => seen.push(objectField(json(line)));
  const watching = watchRunEvents({ ...f, id, pollMs: 20, signal: stop.signal, write });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(moves(seen), finished.slice(0, 2));
  stop.abort();
  await watching;
  // The command itself ends with exit code 0 when it is interrupted.
  const child = spawn(process.execPath, [launcher, 'status', id, '--watch', '--run-store', f.store, '--tree', f.tree],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  const first: unknown = (await once(child.stdout, 'data'))[0];
  assert.ok(Buffer.isBuffer(first));
  assert.deepEqual(moves(lines(first.toString())).at(0), finished[0]);
  child.kill('SIGINT');
  assert.deepEqual(await once(child, 'close'), [0, null]);
  assert.equal((await readRunStatus({ ...f, id })).live, true);
  await downRun({ store: f.store, tree: f.tree, id });
  await run.running;

  const path = join(f.store, id + '.events.jsonl');
  const closing = JSON.stringify({ run: id, type: 'truncated' });
  const filler = JSON.stringify({ run: id, type: 'job', job: 'j'.repeat(100) }) + '\n';
  const kept = Math.floor((256 * 1024 - closing.length - 20) / filler.length);
  const beyond = ' '.repeat(256 * 1024) + filler + filler.slice(0, 20);
  await writeFile(path, 'not json\n' + filler.repeat(kept) + closing + '\n' + beyond);
  const printed: Entry[] = [];
  await watchRunEvents({ ...f, id, pollMs: 20, write: (line) => printed.push(objectField(json(line))) });
  assert.equal(printed.length, kept + 1);
  assert.deepEqual(printed.at(-1), { run: id, type: 'truncated' });
});

void test('down falls back to the stop file when the endpoint is missing, unproven or silent', async (t) => {
  const silent = createServer(() => {}).listen(0, '127.0.0.1');
  await once(silent, 'listening');
  const held = new Set<Socket>();
  silent.on('connection', (socket) => held.add(socket));
  t.after(() => {
    for (const socket of held) socket.destroy();
    silent.close();
  });
  const f = await fixture(t);
  const rewrite = async (run: Started, change: object) => writeFile(run.control,
    JSON.stringify({ ...objectField(json(await readFile(run.control, 'utf8'))), ...change }));
  const address = silent.address();
  assert.ok(address && typeof address === 'object');
  const cases: Record<string, (run: Started) => Promise<void>> = {
    missing: (run) => rm(run.control),
    'wrong key': (run) => rewrite(run, { key: 'b'.repeat(64) }),
    'another generation': (run) => rewrite(run, { generation: randomUUID() }),
    silent: (run) => rewrite(run, { port: address.port }),
  };
  for (const [name, spoil] of Object.entries(cases)) {
    const run = await start(f);
    const { id } = run;
    await spoil(run);
    assert.equal((await readRunStatus({ ...f, id })).live, false, name);
    const began = Date.now();
    const { record, issues } = await downRun({ store: f.store, tree: f.tree, id });
    assert.ok(Date.now() - began < 15_000, name);
    assert.deepEqual([record.status, issues], ['stopped', []], name);
    assert.equal(await exists(join(f.store, id + '.stop')), true, name);
    assert.equal((await run.running).record.status, 'stopped', name);
    assert.deepEqual(moves(await recorded(f, id)), finished, name);
  }
  // The silent endpoint held one status and one drain request, and neither blocked the run's cleanup.
  assert.equal(held.size, 2);
});
