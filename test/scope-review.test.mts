import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compilePlan } from '../src/plan/compiler.ts';
import type { Plan, Value } from '../src/plan/contracts.ts';
import { resolveCapabilities } from '../src/trust/capabilities.ts';
import { present } from './json.mts';
async function fixture(t: TestContext): Promise<Plan> {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-scope-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(join(tree, 'compose.yaml'), 'services:\n  app:\n    image: busybox:1.37\n');
  return compilePlan({ tree });
}
void test('review binds a persistent mount to its named runtime and rejects unresolved build and file scope', async (t) => {
  const plan = await fixture(t);
  const tree = plan.inventory.tree.root;
  const container = present(plan.capabilities.containers[0]);
  const location = present(plan.workloads[0]).location;
  const review = () => resolveCapabilities(plan, [], [tree]);
  container.build = '.';
  await assert.rejects(review(), { code: 'TRUST_BUILD' });
  container.build = undefined;
  container.storage.push({
    kind: 'volume',
    source: 'store',
    target: '/state',
    location,
    lifetime: 'persistent',
    noCopy: true,
  });
  await assert.rejects(review(), { code: 'TRUST_PERSISTENT_VOLUME' });
  const rows = await resolveCapabilities(plan, [], [tree], {
    type: 'docker',
    instance: 'local',
    version: null,
    options: {},
  });
  const mount = present(rows.find((r) => r.capability.kind === 'persistentVolume')).capability;
  assert.equal(mount.scope['project'], tree);
  assert.equal(mount.scope['readOnly'], false);
  assert.equal(mount.scope['instance'], 'local');
  container.storage.pop();
  plan.inputs['cfg'] = { type: 'file', location, values: ['./compose.yaml'], default: undefined };
  await assert.rejects(review(), { code: 'TRUST_PATH' });
  plan.inputs['cfg'].values = [];
  plan.inputs['cfg'].value = 'compose.yaml';
  await assert.rejects(review(), { code: 'TRUST_INPUT' });
});
void test('review deduplicates secret references across probes and arguments and excludes dropped bindings', async (t) => {
  const plan = await fixture(t);
  const app = present(plan.workloads[0]);
  const location = app.location;
  const value: Extract<Value, { kind: 'reference' }> = {
    kind: 'reference',
    path: 'secrets.api',
    phase: 'secret',
    namespace: 'secrets',
    field: 'api',
    target: undefined,
    type: 'string',
    domain: 'string',
  };
  app.argvData = [value];
  app.probe = { kind: 'argv', argv: [value] };
  const base = { location, origin: { kind: 'overlay' }, rule: { priority: 'exact', location } } as const;
  app.environment = [
    { ...base, key: 'TOKEN', action: 'bind', value },
    { ...base, key: 'OMIT', action: 'drop' },
  ];
  app.outputValues = { token: { sensitive: true, location, value } };
  const rows = (await resolveCapabilities(plan, [], [plan.inventory.tree.root])).map((r) => r.capability);
  assert.deepEqual(
    rows.filter((c) => c.kind === 'secret').map((c) => c.scope['name']),
    ['api'],
  );
  assert.deepEqual(
    rows.filter((c) => c.kind === 'environment').map((c) => c.scope['key']),
    ['TOKEN'],
  );
  const output = present(rows.find((c) => c.kind === 'output'));
  assert.deepEqual(output.scope, { key: 'token', sensitive: true, type: 'string' });
  assert.ok(output.detail);
});
