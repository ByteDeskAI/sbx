import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compilePlan } from '../src/plan/compiler.ts';
import type { Reference, Value } from '../src/plan/contracts.ts';
import { prepareRuntime } from '../src/run/preflight.ts';
import { createContext, required } from '../src/run/stages/context.ts';
import { launchListeners } from '../src/run/stages/listeners.ts';
import { inertRun } from './fixtures/inert-run.ts';
import { present } from './json.mts';
function ref(phase: Reference['phase'], field: string, target = 'issuer'): Extract<Value, { kind: 'reference' }> {
  return {
    kind: 'reference',
    phase,
    path: field,
    field,
    namespace: phase,
    target,
    domain: 'string',
    type: 'string',
  };
}
async function fixture(t: TestContext) {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-private-stage-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  const argv = [process.execPath, 'tool'];
  const service = { run: 'native', workload: {}, argv };
  await writeFile(
    join(tree, 'sandbox.yaml'),
    JSON.stringify({
      apiVersion: 'sandbox/v1alpha1',
      source: { kind: 'overlay' },
      services: { app: service, issuer: service },
      instance: { listeners: { web: { tls: { provider: { argv, output: { cert: 'file', key: 'file', ca: 'file' } } } } } },
    }),
  );
  const plan = await compilePlan({ tree });
  const path = await realpath(process.execPath);
  const executables = ['issuer', 'app', 'web'].map((id) => ({
    id,
    phase: id === 'web' ? 'certificateProvider' : 'native',
    path,
    device: '1',
    inode: '1',
    owner: 1,
    sha256: 'a'.repeat(64),
  }));
  const prepared = prepareRuntime(plan, executables);
  const calls: string[] = [];
  const run = inertRun(() => assert.fail('unexpected journal mutation'), {
    workPath: tree,
    async retireProcess() {
      calls.push('retire');
    },
  });
  const build = (missing = false) =>
    createContext(
      {
        plan,
        prepared: missing ? undefined : prepared,
        run,
        executables,
        plugins: {},
        imageGrants: [],
        log: {
          full: false,
          append() {
            assert.fail('private output was logged');
          },
          close() {},
        },
      },
      { tree },
      { grantStore: tree },
      {},
      {
        async start(_journal, command, capture) {
          calls.push('start');
          assert.ok(command.env['SBX_TLS_OUTPUT']);
          capture(Buffer.from('private'));
          return {
            child: new ChildProcess(),
            identity: { pid: 123, start: 'fake' },
            closed: true,
            exit: Promise.resolve({ code: 9, signal: null }),
            drained: Promise.resolve(),
          };
        },
        async inspect() {
          return null;
        },
        async stop() {
          calls.push('stop');
        },
        async forget() {
          calls.push('forget');
        },
      },
      async () => true,
    );
  return {
    build,
    app: required(prepared.workloads, 'app'),
    issuer: required(prepared.workloads, 'issuer'),
    calls,
  };
}
void test('private logs follow environment, provider output and probe references conservatively', async (t) => {
  const { build, app, issuer } = await fixture(t);
  const location = app.location;
  assert.throws(() => build(true), { code: 'RUN_START_FAILED' });
  app.probe = { kind: 'argv', argv: [ref('environment', 'TOKEN')] };
  const binding = {
    key: 'TOKEN',
    location,
    origin: { kind: 'overlay' },
    rule: { priority: 'exact', location },
    action: 'bind',
  } as const;
  app.environment = [{ ...binding, value: ref('output', 'token') }];
  assert.equal(build().privateLogs.has('app'), true);
  issuer.outputValues = { token: { value: ref('identity', 'username'), location, sensitive: false } };
  assert.equal(build().privateLogs.has('app'), false);
  issuer.outputValues = { token: { value: ref('identity', 'password'), location, sensitive: false } };
  assert.equal(build().privateLogs.has('app'), true);
  issuer.outputValues = { token: { value: ref('identity', 'username'), location, sensitive: true } };
  assert.deepEqual([...build().privateLogs].sort(), ['app', 'issuer']);
  app.environment = [];
  app.probe = { kind: 'argv', argv: [ref('output', 'token', 'absent')] };
  assert.equal(build().privateLogs.has('app'), true);
});
void test('certificate provider failure retires its child without publishing a listener or private output', async (t) => {
  const { build, calls } = await fixture(t);
  const ctx = build();
  await mkdir(ctx.tmp);
  await assert.rejects(launchListeners(ctx), { code: 'TLS_PROVIDER', step: 'web', exitCode: 9 });
  assert.deepEqual(calls, ['start', 'stop', 'retire', 'forget']);
  const tls = present(ctx.plan.instance.listeners[0]).tls;
  assert.ok(tls !== 'off' && tls.provider);
  tls.provider.argv = ['uncompiled'];
  await assert.rejects(launchListeners(ctx), /Missing compiled/);
  assert.equal(ctx.listeners.size, 0);
  assert.equal(calls.length, 4);
});
