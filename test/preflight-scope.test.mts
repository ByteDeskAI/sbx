import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compilePlan } from '../src/plan/compiler.ts';
import { prepareRuntime } from '../src/run/preflight.ts';
import { FakeEngine } from './conformance/fakes.ts';
import { present } from './json.mts';
async function root(t: TestContext): Promise<string> {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-preflight-scope-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  return tree;
}
function pin(id: string, phase: string) {
  return { id, phase, path: process.execPath, device: '1', inode: '1', owner: 1, sha256: 'a'.repeat(64) };
}
void test('Compose health dependencies need enabled probes and a state-capable engine', async (t) => {
  const tree = await root(t);
  await writeFile(
    join(tree, 'compose.yaml'),
    JSON.stringify({
      services: {
        db: { image: 'db', healthcheck: { test: ['CMD', 'ready'] } },
        app: { image: 'app', depends_on: { db: { condition: 'service_healthy' } } },
      },
    }),
  );
  const plan = await compilePlan({ tree });
  const engine = new FakeEngine();
  const db = present(plan.workloads.find((w) => w.id === 'db'));
  assert.equal(prepareRuntime(plan, [], engine).order[0]?.id, 'db');
  engine.capabilities = () => ['images', 'networks', 'containers'];
  assert.throws(() => prepareRuntime(plan, [], engine), /report workload state/);
  for (const probe of [{ test: ['NONE'] }, { disabled: true }]) {
    db.probe = probe;
    assert.throws(() => prepareRuntime(plan, [], engine), /requires a configured readiness probe/);
  }
});
void test('static TLS inputs cannot be replaced by build publication and argv probes need a separate pin', async (t) => {
  const tree = await root(t);
  await mkdir(join(tree, 'tls'));
  for (const name of ['cert', 'key', 'ca']) await writeFile(join(tree, 'tls', name), 'fixture');
  const argv = [process.execPath, 'tool'];
  await writeFile(
    join(tree, 'sandbox.yaml'),
    JSON.stringify({
      apiVersion: 'sandbox/v1alpha1',
      source: { kind: 'overlay' },
      instance: { listeners: { local: { tls: { cert: 'tls/cert', key: 'tls/key', ca: 'tls/ca' } } } },
      services: { app: { run: 'native', workload: {}, argv, probe: { kind: 'argv', argv } } },
      jobs: { build: { stage: 'build', argv, inputs: ['source'], outputs: ['tls'], consumers: ['app'] } },
    }),
  );
  const plan = await compilePlan({ tree });
  const pins = [pin('app', 'native'), pin('build', 'native')];
  assert.throws(() => prepareRuntime(plan, pins), /Resolve every host executable/);
  assert.throws(() => prepareRuntime(plan, [...pins, pin('app', 'probe')]), /file the plan reads/);
});
void test('certificate provider pins are checked even when every workload is containerized', async (t) => {
  const tree = await root(t);
  const provider = { argv: [process.execPath, 'provider'], output: { cert: 'file', key: 'file', ca: 'file' } };
  await writeFile(
    join(tree, 'sandbox.yaml'),
    JSON.stringify({
      apiVersion: 'sandbox/v1alpha1',
      source: { kind: 'overlay' },
      instance: { listeners: { local: { tls: { provider } } } },
      services: { app: { run: 'container', workload: { image: 'app' } } },
    }),
  );
  const plan = await compilePlan({ tree });
  const engine = new FakeEngine();
  assert.throws(() => prepareRuntime(plan, [], engine), /certificate provider/);
  assert.ok(
    prepareRuntime(plan, [pin('local', 'certificateProvider')], engine).paths.has('certificateProvider:local'),
  );
});
