import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compilePlan } from '../src/plan/compiler.ts';
import type { Plan } from '../src/plan/contracts.ts';
import { prepareRuntime } from '../src/run/preflight.ts';
import { FakeEngine } from './conformance/fakes.ts';
import { present } from './json.mts';
async function compile(t: TestContext, data: object): Promise<Plan> {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-profile-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(
    join(tree, 'sandbox.yaml'),
    JSON.stringify({ apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' }, ...data }),
  );
  return compilePlan({ tree });
}
const web = { run: 'native', workload: {}, argv: [process.execPath, 'server'], endpoint: { port: 'auto' } };
void test('profile overrides require declared forwarding routes and active TCP targets', async (t) => {
  const services = { web, worker: { run: 'native', workload: {}, argv: [process.execPath, 'worker'] } };
  const instance = { listeners: { local: {} } };
  const match = { kind: 'prefix', path: '/' };
  const api = { listener: 'local', match, target: 'web' };
  for (const [routes, override] of [
    [{ api }, { absent: 'web' }],
    [{ api: { listener: 'local', match, reject: 410 } }, { api: 'web' }],
    [{ api }, { api: 'worker' }],
  ] as const) {
    await assert.rejects(compile(t, { services, instance, routes, profiles: { demo: { routes: override } } }), {
      code: 'INVALID_REFERENCE',
    });
  }
  const plan = await compile(t, {
    services,
    instance,
    routes: { api },
    profiles: { demo: { routes: { api: 'web' } } },
  });
  assert.equal(plan.routes[0]?.target, 'web');
});
void test('the planner and preflight require a running, executable database target', async (t) => {
  const services = { db: { run: 'container', workload: { image: 'postgres:16' } } };
  const fill = { stage: 'beforeReady', seed: { database: 'db', user: 'app', name: 'app' } };
  await assert.rejects(
    compile(t, {
      services,
      jobs: { fill: { ...fill, needs: [{ target: 'db', condition: 'completedSuccessfully' }] } },
    }),
    { code: 'INVALID_SEED_TARGET' },
  );
  const plan = await compile(t, { services, jobs: { fill } });
  const engine = new FakeEngine();
  const capabilities = engine.capabilities();
  engine.capabilities = () => capabilities.filter((c) => c !== 'exec');
  assert.throws(() => prepareRuntime(plan, [], engine), /requires container exec/);
  engine.capabilities = () => capabilities;
  const dep = present(plan.workloads.find((w) => w.id === 'fill')?.dependencies[0]);
  dep.condition = 'completedSuccessfully';
  assert.throws(() => prepareRuntime(plan, [], engine), /must keep running/);
});
void test('build consumers and service declarations must be unique and runnable', async (t) => {
  const services = { web };
  const build = {
    stage: 'build',
    argv: [process.execPath, 'build'],
    inputs: ['source'],
    outputs: ['out'],
    consumers: ['missing'],
  };
  await assert.rejects(compile(t, { services, jobs: { make: build } }), { code: 'INVALID_DEPENDENCY' });
  await assert.rejects(
    compile(t, { services, jobs: { web: { argv: [process.execPath], stage: 'afterReady' } } }),
    { code: 'WORKLOAD_COLLISION' },
  );
  for (const run of ['container', 'native'])
    await assert.rejects(compile(t, { services: { app: { workload: {}, run } } }), {
      code: 'MISSING_RUNNER_INPUT',
    });
});
