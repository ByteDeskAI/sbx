import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compilePlan } from '../src/plan/compiler.ts';
import { prepareRuntime } from '../src/run/preflight.ts';
import { createContext, required } from '../src/run/stages/context.ts';
import { awaitReadiness, inspect } from '../src/run/stages/readiness.ts';
import { startNative } from '../src/run/stages/start.ts';
import type { Current } from '../src/run/stages/contracts.ts';
import type { ProcessHandle } from '../src/run/processes.ts';
import { inertRun } from './fixtures/inert-run.ts';
import { present } from './json.mts';

function handle(): ProcessHandle {
  return {
    child: new ChildProcess(),
    identity: { pid: 33, start: 'fixture' },
    closed: false,
    exit: Promise.resolve({ code: 0, signal: null }),
    drained: Promise.resolve(),
  };
}
async function fixture(t: TestContext) {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-probes-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await mkdir(join(tree, 'tmp'));
  const argv = [process.execPath, 'fixture'];
  await writeFile(
    join(tree, 'sandbox.yaml'),
    JSON.stringify({
      apiVersion: 'sandbox/v1alpha1',
      source: { kind: 'overlay' },
      services: {
        app: {
          run: 'native',
          workload: {},
          argv,
          probe: { kind: 'argv', argv: [process.execPath, 'probe'] },
          outputs: { port: { type: 'port', from: '${fixture.port}' } },
        },
      },
    }),
  );
  const plan = await compilePlan({ tree });
  const path = await realpath(process.execPath);
  const executables = ['native', 'probe'].map((phase) => ({
    id: 'app',
    phase,
    path,
    device: '1',
    inode: '1',
    owner: 1,
    sha256: 'a'.repeat(64),
  }));
  const prepared = prepareRuntime(plan, executables);
  const events: string[] = [];
  const run = inertRun(() => assert.fail('journal'), {
    workPath: tree,
    emit: (type) => events.push(type),
    async retireProcess() {
      events.push('retire');
    },
  });
  const ctx = createContext(
    {
      plan,
      run,
      prepared,
      executables,
      plugins: {},
      imageGrants: [],
      log: { full: false, append() {}, close() {} },
    },
    { tree },
    { grantStore: tree },
    { clock: () => 100 },
    {
      async inspect() {
        return null;
      },
      async stop() {},
      async forget() {},
      async start(_r, cmd) {
        const file = cmd.env['SBX_FIXTURE_EXPORTS'];
        if (file) await writeFile(file, JSON.stringify({ port: 4321 }));
        return handle();
      },
    },
    async () => true,
  );
  return { ctx, events, app: required(ctx.workloads, 'app') };
}
void test('a pre-readiness collision retires the old fixture and revalidates exports exactly once', async (t) => {
  const { ctx, events, app } = await fixture(t);
  const current: Current = { generation: 'gen', triedPorts: new Set([4000]) };
  await startNative(ctx, app, current);
  const previous = present(current.exports);
  present(current.child).result = { code: 98, signal: null };
  await awaitReadiness(ctx, app, current);
  await assert.rejects(stat(previous.directory), { code: 'ENOENT' });
  assert.notEqual(previous.directory, current.exports?.directory);
  assert.deepEqual(ctx.fixtures.get('app'), { port: 4321 });
  assert.deepEqual(events, ['retire', 'retire', 'probe']);
  await awaitReadiness(ctx, app, current);
  assert.equal(events.length, 3);
});
void test('argv probes reject uncompiled commands, report launch failures and honor cancellation', async (t) => {
  const { ctx, app } = await fixture(t);
  const current = { child: handle(), generation: 'g' };
  const inspectApp = () => inspect(ctx, app, current, ctx.signal);
  const probe = app.probe;
  app.probe = { kind: 'argv', argv: ['uncompiled'] };
  assert.equal((await inspectApp())?.code, 'PROBE_FAILED');
  app.probe = probe;
  ctx.processes.start = async () => {
    throw new Error('spawn failed');
  };
  assert.equal((await inspectApp())?.code, 'PROBE_FAILED');
  ctx.cancel.abort(new Error('cancelled'));
  await assert.rejects(inspectApp(), /cancelled/);
});
void test('exit during an argv probe and exhausted collision retries do not start a new generation', async (t) => {
  const { ctx, app } = await fixture(t);
  const child = handle();
  const current = { child, generation: 'g', triedPorts: new Set([1, 2, 3]) };
  ctx.processes.start = async () => {
    child.result = { code: 98, signal: null };
    return handle();
  };
  await assert.rejects(awaitReadiness(ctx, app, current), { code: 'WORKLOAD_EXITED', exitCode: 98 });
  assert.equal(current.child, child);
  child.result = { spawnFailed: true };
  assert.equal((await inspect(ctx, app, current, ctx.signal))?.code, 'WORKLOAD_EXITED');
});
