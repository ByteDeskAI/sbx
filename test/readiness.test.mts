import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compilePlan } from '../src/plan/compiler.ts';
import type { Expected, Observation, ResourceKind } from '../src/run/docker-contracts.ts';
import { RunError } from '../src/run/errors.ts';
import { prepareRuntime } from '../src/run/preflight.ts';
import { processAdapter, type ProcessHandle } from '../src/run/processes.ts';
import { createContext } from '../src/run/stages/context.ts';
import type { Current, Endpoint, Workload } from '../src/run/stages/contracts.ts';
import { awaitReadiness, checkDependencies, health, inspect, inspectPublication, nativeOwnershipFailure } from '../src/run/stages/readiness.ts';
import { FakeEngine } from './conformance/fakes.ts';
import { inertRun } from './fixtures/inert-run.ts';
import { present } from './json.mts';

const endpoint: Endpoint = { workload: 'app', host: '127.0.0.1', port: 3100, target: 80, protocol: 'tcp' };
function child(): ProcessHandle {
  return { child: new ChildProcess(), identity: { pid: 123, start: 'fake' }, closed: false,
    exit: Promise.resolve({code: 0, signal: null}), drained: Promise.resolve() };
}

async function fixture(t: TestContext) {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-health-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(join(tree, 'compose.yaml'), 'services:\n  app:\n    image: busybox:1.37\n');
  const plan = await compilePlan({ tree });
  const engine = new FakeEngine();
  const events: object[] = [];
  const observed: { value: Observation | null } = { value: { id: 'owned', labels: {}, running: true } };
  function inspectResource(kind: ResourceKind, id: string): Promise<Observation | null>;
  function inspectResource<T>(kind: ResourceKind, id: string, read: (expected: Expected, item: Observation) => T | Promise<T>): Promise<T | null>;
  async function inspectResource<T>(_kind: ResourceKind, id: string, read?: (expected: Expected, item: Observation) => T | Promise<T>): Promise<T | Observation | null> {
    const item = observed.value;
    if (!item || item.id !== id) return null;
    return read ? read({id, labels: item.labels}, item) : item;
  }
  const run = inertRun(() => assert.fail('unexpected run mutation'), {
    resources: () => [], inspectResource, emit: (type, fields) => events.push({type, ...fields}),
  });
  const prepared = prepareRuntime(plan, [], engine);
  const ctx = createContext({ plan, run, prepared, executables: [], plugins: {}, imageGrants: [],
    log: { full: false, append() {}, close() {} } }, {tree}, {grantStore: tree},
    {engine, clock: () => 1000}, processAdapter(), async () => true);
  const workload = present(ctx.workloads.get('app'));
  const current: Current = { generation: 'one', id: 'owned' };
  ctx.live.set(workload.id, current);
  return {ctx, current, engine, events, observed, tree, workload};
}

void test('publication evidence requires the same set of loopback addresses, targets and protocols', async t => {
  const {ctx, current, observed, workload} = await fixture(t);
  const row = { IP: endpoint.host, PublicPort: endpoint.port, PrivatePort: endpoint.target, Type: 'tcp' };
  ctx.endpoints.set('app', [endpoint]);
  const item = present(observed.value);
  for (const ports of [false, [], [null], [row, row], [{...row, IP: '0.0.0.0'}], [{...row, Type: 'udp'}],
    [{...row, PublicPort: 3001}], [{...row, PrivatePort: 81}]]) {
    item.ports = ports;
    assert.equal((await inspect(ctx, workload, current, ctx.signal))?.code, 'RESOURCE_MISSING');
  }
  item.ports = [row, {PrivatePort: 90}];
  assert.equal(await inspect(ctx, workload, current, ctx.signal), null);
  item.running = false;
  assert.equal((await health(ctx))?.code, 'WORKLOAD_EXITED');
  assert.equal(await inspectPublication(ctx, 'app', {generation: 'none'}), null);
  observed.value = null;
  assert.equal((await health(ctx))?.code, 'RESOURCE_MISSING');
});

void test('readiness gates health checks, dependencies and cached observations', async t => {
  const {ctx, current, engine, events, observed, workload} = await fixture(t);
  const checked: Workload = { ...workload, probe: { test: ['CMD', 'true'] } };
  engine.state = async () => ({running: true, exitCode: 0, health: 'starting'});
  assert.equal((await inspect(ctx, checked, current, ctx.signal))?.code, 'PROBE_FAILED');
  engine.state = async () => ({running: true, exitCode: 0, health: 'healthy'});
  await awaitReadiness(ctx, checked, current);
  assert.equal(current.readyAt, 1000);
  observed.value = null;
  await awaitReadiness(ctx, checked, current);
  assert.deepEqual(events, [{type: 'probe', step: 'app', outcome: 'ready'}]);
  const edge = {target: 'dependency', required: true, condition: 'started', restart: false, location: workload.location};
  const consumer = { ...workload, dependencies: [edge] };
  await assert.rejects(checkDependencies(ctx, consumer), {code: 'RESOURCE_MISSING'});
  ctx.jobStates.set(edge.target, {status: 'failed'});
  await assert.rejects(checkDependencies(ctx, consumer), {code: 'DEPENDENCY_FAILED'});
  for (const status of ['skipped', 'succeeded']) {
    ctx.jobStates.set(edge.target, {status});
    await checkDependencies(ctx, consumer);
  }
  ctx.jobStates.clear();
  ctx.live.set(edge.target, current);
  await checkDependencies(ctx, consumer);
  await checkDependencies(ctx, {...consumer, references: [{...edge, effectiveTarget: 'app'}]});
});

void test('lost build outputs and resource inspection failures have distinct health results', async t => {
  const {ctx, tree} = await fixture(t);
  ctx.buildGeneration = 1;
  const output = join(tree, 'result');
  ctx.outputs.push(output);
  assert.equal((await health(ctx))?.step, 'build-output');
  await symlink(join(tree, 'compose.yaml'), output);
  assert.equal((await health(ctx))?.code, 'RESOURCE_MISSING');
  await rm(output);
  await writeFile(output, 'ok');
  assert.equal(await health(ctx), undefined);
  ctx.run.resources = () => [{kind: 'container', id: 'owned', logical: 'app'}, {kind: 'network', id: 'lost', logical: 'private'}];
  assert.equal((await health(ctx))?.step, 'network');
  ctx.run.resources = () => { throw new RunError('ENGINE_UNAVAILABLE', 'offline', {step: 'inspect'}); };
  assert.equal((await health(ctx))?.step, 'inspect');
  ctx.run.resources = () => { throw new Error('offline'); };
  assert.equal((await health(ctx))?.code, 'RESOURCE_UNKNOWN');
  ctx.cancel.abort();
  assert.equal(await health(ctx), null);
});

void test('unavailable ownership evidence is distinct from a mismatch and clears on recovery', async t => {
  const {ctx, workload, events} = await fixture(t);
  const handle = child();
  const current: Current = {generation: 'one', child: handle, endpoint};
  ctx.verifyListener = async () => false;
  const mismatch = await nativeOwnershipFailure(ctx, 'app', current);
  assert.equal(mismatch?.code, 'ENDPOINT_OWNERSHIP');
  assert.equal(mismatch?.unavailable, undefined);
  ctx.verifyListener = async () => { throw new Error('reader unavailable'); };
  assert.equal((await nativeOwnershipFailure(ctx, 'app', current))?.unavailable, true);
  ctx.verifyListener = async () => true;
  assert.equal(await nativeOwnershipFailure(ctx, 'app', current), undefined);
  assert.equal(current.ownershipFailure, undefined);
  handle.result = {spawnFailed: true};
  assert.equal((await inspect(ctx, workload, current, ctx.signal))?.code, 'WORKLOAD_EXITED');
  handle.result = {code: 98, signal: null};
  current.triedPorts = new Set([1, 2, 3]);
  await assert.rejects(awaitReadiness(ctx, workload, current), {code: 'WORKLOAD_EXITED', exitCode: 98});
  assert.deepEqual(events, [{type: 'probe', step: 'app', outcome: 'failed', code: 'WORKLOAD_EXITED'}]);
});
