import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compilePlan } from '../src/plan/compiler.ts';
import { containerLauncher, launchContainers } from '../src/run/containers.ts';
import { RunError } from '../src/run/errors.ts';
import { runtimeValues } from '../src/run/values.ts';
import { inertRun } from './fixtures/inert-run.ts';
import { FakeEngine } from './conformance/fakes.ts';
import { present } from './json.mts';
const publication = { host: '127.0.0.1', port: 42100, target: 8080, protocol: 'tcp' } as const;
async function fixture(t: TestContext) {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-ports-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(
    join(tree, 'compose.yaml'),
    JSON.stringify({
      services: { app: { image: 'api', ports: [8080], depends_on: ['db'] }, db: { image: 'db' } },
    }),
  );
  const plan = await compilePlan({ tree });
  const starts: string[] = [];
  const run = inertRun(() => assert.fail('unexpected journal effect'), {
    async pinEngine() {},
    async create(...[, id]) {
      return id;
    },
    async startContainer(id) {
      starts.push(id);
      return id === 'app' ? [publication] : [];
    },
  });
  const values = runtimeValues(plan, new Map(plan.workloads.map((w) => [w.id, w])), new Map());
  const app = present(plan.workloads.find((w) => w.id === 'app'));
  return { plan, run, app, values, starts, engine: new FakeEngine() };
}
void test('forward-only engines retain the process handle privately and restore the same binding', async (t) => {
  const { run, app, values, engine } = await fixture(t);
  engine.capabilities = () => ['forward'];
  run.startContainer = async () => [];
  const calls: string[] = [];
  const launcher = containerLauncher(run, engine, values, undefined, undefined, {
    async open(id, ports) {
      calls.push(id);
      assert.equal(ports[0]?.target, 8080);
      return [
        {
          ...publication,
          startedAt: 1,
          child: {
            child: new ChildProcess(),
            identity: { pid: 7, start: 'fake' },
            closed: false,
            exit: Promise.resolve({ code: 0, signal: null }),
            drained: Promise.resolve(),
          },
        },
      ];
    },
    async restore(id, opened) {
      calls.push(id);
      assert.equal(opened[0]?.child.identity.pid, 7);
    },
  });
  await launcher.prepare([app]);
  const started = await launcher.start(app);
  assert.deepEqual(started.publications, [publication]);
  await launcher.restore(started.id, present(started.forwards));
  assert.deepEqual(calls, ['app', 'app']);
  const unsupported = containerLauncher(run, engine, values);
  assert.throws(() => unsupported.restore('app', []), { code: 'ENGINE_PUBLICATION' });
  run.pinEngine = async () => {
    throw new RunError('ENGINE_UNAVAILABLE', 'test');
  };
  await assert.rejects(unsupported.prepare([app]), { code: 'ENGINE_UNAVAILABLE', step: 'engine' });
});
void test('compatibility launcher starts providers first, labels publications and refuses health dependencies', async (t) => {
  const { plan, app, starts, run, engine } = await fixture(t);
  assert.deepEqual(await launchContainers(plan, run, engine), {
    publications: [{ ...publication, workload: 'app' }],
  });
  assert.deepEqual(starts, ['db', 'app']);
  const edge = present(app.dependencies[0]);
  edge.condition = 'healthy';
  await assert.rejects(launchContainers(plan, run, engine), /started dependencies/);
  edge.condition = 'started';
  edge.effectiveTarget = 'inactive';
  await launchContainers(plan, run, engine);
  assert.equal(starts.length, 4);
});
