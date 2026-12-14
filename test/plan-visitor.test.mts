import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { compilePlan } from '../src/plan/compiler.ts';
import { checkGraph } from '../src/plan/graph.ts';
import { walkPlan } from '../src/plan/walk.ts';
import { expandOverlay, mergeServiceSpecs } from '../src/plan/expand.ts';
import type { Overlay } from '../src/plan/config.ts';
import type { OverlayData } from '../src/plan/overlay.ts';
import type { Plan, Profile } from '../src/plan/contracts.ts';

const location = { file: 'sandbox.yaml' };
const native = { run: 'native' as const, argv: ['app'] };
function overlay(data: OverlayData): Overlay {
  return {
    data: { apiVersion: 'sandbox/v1alpha2', ...data },
    file: location.file,
    version: 'sandbox/v1alpha2',
    at: () => location,
  };
}
async function fixture(t: TestContext, data: object): Promise<Plan> {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-graph-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(
    join(tree, location.file),
    JSON.stringify({ apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' }, ...data }),
  );
  return compilePlan({ tree });
}

void test('template descendants retain inherited outputs and file decisions across profiles', () => {
  const fields = mergeServiceSpecs(
    { outputs: { x: { type: 'string', from: '${env.X}' } }, envFiles: { one: { replace: true } } },
    { outputs: { y: { type: 'string', from: '${env.Y}' } }, envFiles: { two: { keys: ['RATE'] } }, needs: ['db'] },
  );
  assert.deepEqual(Object.keys(fields.outputs ?? {}), ['x', 'y']);
  assert.deepEqual(Object.keys(fields.envFiles ?? {}), ['one', 'two']);
  assert.deepEqual(fields.needs, ['db']);
  const templates = { base: native, child: { use: 'base' } };
  const dev = expandOverlay(
    overlay({ templates, profiles: { dev: { services: { api: { use: 'child' }, web: { use: 'child' } } } } }),
    'dev',
  );
  assert.deepEqual(dev.config.data.services?.['api']?.argv, ['app']);
  assert.throws(() => expandOverlay(overlay({ templates: { base: { use: 'child' }, child: { use: 'base' } } })), {
    code: 'DEPENDENCY_CYCLE',
  });
  assert.throws(() => expandOverlay(overlay({ profiles: { dev: { services: { api: { use: 'missing' } } } } })), {
    code: 'INVALID_REFERENCE',
  });
  assert.throws(() => expandOverlay(overlay({ profiles: { dev: { jobs: ['missing'] } } })), {
    code: 'INVALID_PROFILE',
  });
});

void test('dependency validation distinguishes missing, excluded, optional and later-stage providers', async (t) => {
  const plan = await fixture(t, { services: { api: native, db: native } });
  const api = plan.workloads.find((w) => w.id === 'api'),
    db = plan.workloads.find((w) => w.id === 'db');
  assert.ok(api && db);
  const graph = new Map([
    [api.id, api],
    [db.id, db],
  ]);
  const profile: Profile = { include: [], omit: [], sourceProfiles: [] };
  const validate = () =>
    checkGraph(graph, plan.inventory.workloads, new Map([[null, profile]]), profile, overlay({}));
  const invalid = { code: 'INVALID_DEPENDENCY' };
  api.dependencies = [{ target: 'missing', required: true, condition: 'started', restart: false, location }];
  assert.throws(validate, invalid);
  const edge = api.dependencies[0];
  assert.ok(edge);
  edge.target = 'db';
  db.run = 'exclude';
  assert.throws(validate, invalid);
  db.run = 'native';
  edge.required = '$FLAG';
  assert.throws(validate, { code: 'UNRESOLVED_SOURCE' });
  edge.required = true;
  edge.condition = 'completedSuccessfully';
  assert.throws(validate, invalid);
  edge.condition = 'started';
  api.stage = 'build';
  assert.throws(validate, invalid);
  delete api.stage;
  db.stage = 'afterReady';
  assert.throws(validate, invalid);
  delete db.stage;
  profile.omit = ['db'];
  assert.throws(validate, invalid);
  edge.required = false;
  api.references = [edge];
  validate();
  assert.deepEqual(api.references, []);
  assert.deepEqual(api.dependencies, []);
  db.run = 'fake';
  db.replacement = undefined;
  assert.throws(validate, { code: 'INVALID_REPLACEMENT' });
  db.replacement = 'api';
  api.role = 'job';
  assert.throws(validate, { code: 'INVALID_REPLACEMENT' });
});

void test('plan visitors rewrite nested command and engine data without changing the source', async (t) => {
  const plan = await fixture(t, {
    services: {
      api: {
        ...native,
        probe: { kind: 'argv', argv: ['probe'] },
        outputs: { port: { type: 'port', from: '${fixture.port}' } },
      },
    },
  });
  const api = plan.workloads[0];
  assert.ok(api);
  api.entrypoint = 'start';
  api.engineOptions = { mock: { args: ['one', { key: 'two' }] } };
  api.probe = { test: ['CMD', 'probe'] };
  const copy = walkPlan(plan, { raw: (item) => (typeof item === 'string' ? 'visited' : undefined) });
  assert.equal(copy.workloads[0]?.entrypoint, 'visited');
  assert.deepEqual(copy.workloads[0]?.engineOptions, { mock: { args: ['visited', { key: 'visited' }] } });
  assert.deepEqual(copy.workloads[0]?.probe?.test, ['visited', 'visited']);
  assert.equal(api.entrypoint, 'start');
  assert.throws(
    () =>
      walkPlan(plan, {
        value: () => ({ kind: 'generated', type: 'string', id: 'key', encoding: 'hex', bytes: 16 }),
      }),
    /Only environment/,
  );
  assert.throws(
    () => walkPlan(plan, { value: () => ({ kind: 'literal', type: 'string', value: 'wrong' }) }),
    /remain a reference/,
  );
});

void test('outputs cannot be arbitrary literals or refer back to themselves', async (t) => {
  const plan = (from: string) =>
    fixture(t, { services: { api: { ...native, outputs: { result: { type: 'string', from } } } } });
  await assert.rejects(plan('literal'), { code: 'INVALID_REFERENCE' });
  await assert.rejects(plan('${services.api.outputs.result}'), { code: 'DEPENDENCY_CYCLE' });
});
