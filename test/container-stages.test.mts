import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compilePlan } from '../src/plan/compiler.ts';
import type { Expected } from '../src/run/runtime-contracts.ts';
import type { ResourceKind, Observation } from '../src/run/docker-contracts.ts';
import type { Operations, Current } from '../src/run/stages/contracts.ts';
import { prepareRuntime } from '../src/run/preflight.ts';
import { captureContainerLogs, createContext, required } from '../src/run/stages/context.ts';
import { inspectPublication, inspect } from '../src/run/stages/readiness.ts';
import { endpointFor } from '../src/run/stages/listeners.ts';
import { runJob, waitContainer } from '../src/run/stages/jobs.ts';
import { start } from '../src/run/stages/start.ts';
import { inertRun } from './fixtures/inert-run.ts';

async function fixture(t: TestContext) {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-stage-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(join(tree, 'compose.yaml'), 'services:\n  app:\n    image: busybox:1.37\n');
  const plan = await compilePlan({ tree });
  const data = { reads: 0, missing: false, text: 'one', captured: '', stateCalls: 0 };
  const engine: Operations = {
    type: 'fake',
    capabilities: () => ['state', 'networks', 'containers', 'images', 'logs', 'publish'],
    async image() {
      return { id: 'image', volumes: [] };
    },
    async logs() {
      return data.text;
    },
    async state() {
      return { running: data.stateCalls++ === 0, exitCode: 7 };
    },
    async exec() {
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const live: Observation = { id: 'cid', labels: {}, running: true };
  type Read<T> = (expected: Expected, live: Observation) => T | Promise<T>;
  function inspectResource(kind: ResourceKind, id: string): Promise<Observation | null>;
  function inspectResource<T>(kind: ResourceKind, id: string, read: Read<T>): Promise<T | null>;
  async function inspectResource<T>(
    kind: ResourceKind,
    id: string,
    read?: Read<T>,
  ): Promise<Observation | T | null> {
    assert.equal(kind, 'container');
    assert.equal(id, 'cid');
    data.reads++;
    if (data.missing) return null;
    return read ? read(live, live) : live;
  }
  const run = inertRun(() => assert.fail('unexpected journal mutation'), {
    workPath: tree,
    inspectResource,
    emit() {},
    async pinEngine() {},
    resources: () => [{ kind: 'container', logical: 'app', id: 'cid' }],
  });
  const ctx = createContext(
    {
      plan,
      run,
      prepared: prepareRuntime(plan, [], engine),
      executables: [],
      plugins: {},
      imageGrants: [],
      log: {
        full: false,
        append(bytes) {
          data.captured += bytes.toString();
        },
        close() {},
      },
    },
    { tree },
    { grantStore: tree },
    { engine, clock: () => 5000 },
    {
      async start() {
        throw new Error('unexpected process');
      },
      async stop() {},
      async forget() {},
      async inspect() {
        return null;
      },
    },
    async () => true,
  );
  const app = required(ctx.workloads, 'app');
  const current: Current = { generation: 'gen', id: live.id, readyAt: 5000 };
  return { ctx, app, current, live, data };
}
void test('container jobs poll until exit and refuse to treat a missing state as completion', async (t) => {
  const { ctx, app, current, data } = await fixture(t);
  await assert.rejects(runJob(ctx, app, current), { code: 'JOB_FAILED', exitCode: 7 });
  assert.equal(data.stateCalls, 2);
  assert.deepEqual(ctx.jobStates.get('app'), { status: 'failed', reason: 'JOB_FAILED', exitCode: 7, at: 5000 });
  data.missing = true;
  await assert.rejects(waitContainer(ctx, app, current), { code: 'RESOURCE_MISSING' });
  ctx.cancel.abort(new Error('cancelled'));
  await assert.rejects(waitContainer(ctx, app, current), /cancelled/);
});
void test('diagnostic logs redact before overlap matching and skip private or missing sources', async (t) => {
  const { ctx, data } = await fixture(t);
  ctx.passwords.push('hide');
  data.text = 'one\nhide\n';
  await captureContainerLogs(ctx, true);
  data.text = 'hide\ntwo';
  await captureContainerLogs(ctx);
  assert.equal(data.reads, 1);
  await captureContainerLogs(ctx, true);
  assert.equal(data.captured, 'one\n[redacted]\ntwo');
  ctx.privateLogs.add('app');
  await captureContainerLogs(ctx, true);
  assert.equal(data.reads, 2);
  ctx.privateLogs.clear();
  data.missing = true;
  await captureContainerLogs(ctx, true);
  assert.equal(data.reads, 3);
  assert.equal(ctx.logCursors.get('cid'), 'two');
});
void test('concurrent listeners share only the pending publication read and reject drift and malformed responses', async (t) => {
  const { ctx, app, current, live, data } = await fixture(t);
  ctx.live.set('app', current);
  ctx.endpoints.set('app', [{ workload: 'app', target: 80, protocol: 'tcp', host: '127.0.0.1', port: 8080 }]);
  const binding = { IP: '127.0.0.1', PrivatePort: 80, PublicPort: 8080, Type: 'tcp' };
  live.ports = [null, {}, binding];
  const targets = await Promise.all([endpointFor(ctx, 'app'), endpointFor(ctx, 'app')]);
  assert.ok(targets.every((target) => target?.current()));
  assert.equal(data.reads, 1);
  for (const ports of [
    'invalid',
    [],
    [{ ...binding, Type: 'udp' }],
    [{ ...binding, PrivatePort: 90 }],
    [{ ...binding, IP: '127.0.0.2' }],
  ]) {
    live.ports = ports;
    assert.equal((await inspect(ctx, app, current, ctx.signal))?.code, 'RESOURCE_MISSING');
  }
  live.running = false;
  live.ports = [];
  assert.equal(await endpointFor(ctx, 'app'), undefined);
  assert.equal((await inspect(ctx, app, current, ctx.signal))?.code, 'WORKLOAD_EXITED');
  assert.equal(await inspectPublication(ctx, 'app', { generation: 'unknown' }), null);
});
void test('image capability mismatch prevents launch and a completed container takes the job path', async (t) => {
  const { ctx, app, data } = await fixture(t);
  await assert.rejects(
    ctx.containers.prepare([{ ...app, imageSource: { source: 'fake', capability: 'unsupported' } }]),
    { code: 'PROVIDER_CAPABILITY', step: 'app' },
  );
  ctx.containers.start = async () => ({ id: 'cid', publications: [], forwards: [] });
  ctx.completed.add('app');
  data.stateCalls = 1;
  await assert.rejects(start(ctx, app), { code: 'JOB_FAILED', step: 'app' });
  assert.equal(ctx.live.has('app'), false);
});
