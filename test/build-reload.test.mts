import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { enrollTrust, reviewTrust, withApprovedPlan } from '../src/trust/index.ts';
import { prepareRuntime } from '../src/run/preflight.ts';
import { reload, signatures } from '../src/run/stages/builds.ts';
import { createContext, required } from '../src/run/stages/context.ts';
import { start } from '../src/run/stages/start.ts';
import { inertRun } from './fixtures/inert-run.ts';

void test('debounced reload checks the approved pins before retiring a generation and renewing readiness', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-restart-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const tree = join(base, 'tree');
  const grantStore = join(base, 'grants');
  const authority = {
    grantStore,
    launcher: fileURLToPath(new URL('../bin/sbx.ts', import.meta.url)),
    executableDirs: [dirname(process.execPath)],
  };
  await mkdir(tree);
  await mkdir(grantStore, { mode: 0o700 });
  await writeFile(
    join(tree, 'sandbox.yaml'),
    JSON.stringify({
      apiVersion: 'sandbox/v1alpha1',
      source: { kind: 'overlay' },
      services: { app: { run: 'native', workload: {}, argv: [process.execPath, 'app'], watch: ['source'] } },
    }),
  );
  const options = { tree };
  await enrollTrust(options, authority, (await reviewTrust(options, authority)).reviewId);
  const checked = await withApprovedPlan(options, authority, (approved) => approved);
  const prepared = prepareRuntime(checked.plan, checked.executables);
  let now = 0;
  const events: string[] = [];
  const run = inertRun(() => assert.fail('unexpected journal mutation'), {
    workPath: base,
    async retireProcess() {
      events.push('retire');
    },
    emit(type) {
      events.push(type);
    },
  });
  const ctx = createContext(
    { ...checked, run, prepared, log: { full: false, append() {}, close() {} } },
    options,
    authority,
    { clock: () => now },
    {
      async inspect() {
        return null;
      },
      async start() {
        events.push('start');
        return {
          child: new ChildProcess(),
          identity: { pid: events.length, start: 'fixture' },
          closed: false,
          exit: Promise.resolve({ code: 0, signal: null }),
          drained: Promise.resolve(),
        };
      },
      async stop() {
        events.push('stop');
      },
      async forget() {
        events.push('forget');
      },
    },
    async () => true,
  );
  const app = required(ctx.workloads, 'app');
  await start(ctx, app);
  const previous = required(ctx.live, 'app');
  ctx.lastWatch = (await signatures(ctx)).watchesNow;
  await writeFile(join(tree, 'source'), 'changed');
  await reload(ctx);
  now = 120;
  const pins = ctx.pins;
  ctx.pins = '[]';
  await assert.rejects(reload(ctx), { code: 'PLAN_CHANGED' });
  assert.equal(ctx.live.get('app'), previous);
  assert.deepEqual(events, ['start']);
  ctx.pins = pins;
  await reload(ctx);
  assert.deepEqual(events, ['start', 'stop', 'retire', 'forget', 'start', 'probe']);
  assert.equal(ctx.pendingRestarts.size, 0);
  const next = required(ctx.live, 'app');
  assert.notEqual(next.generation, previous.generation);
  assert.equal(next.readyAt, 120);
  await reload(ctx);
  assert.equal(ctx.pendingBuild, undefined);
  assert.equal(ctx.live.get('app'), next);
});
