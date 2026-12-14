import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compilePlan } from '../src/plan/compiler.ts';
import type { Plan, Reference, Value, Workload } from '../src/plan/contracts.ts';
import { runtimeValues, references } from '../src/run/values.ts';
import { prepareRuntime } from '../src/run/preflight.ts';
import type { Engine } from '../src/run/containers.ts';
const location = { file: 'compose.yaml' };
function ref(phase: Reference['phase'], field: string, target = 'api'): Extract<Value, { kind: 'reference' }> {
  return {
    kind: 'reference',
    phase,
    field,
    target,
    namespace: 'services',
    path: field,
    type: 'string',
    domain: 'string',
  };
}
const engine: Engine = {
  type: 'test',
  capabilities: () => [],
  image: () => assert.fail('preflight must not resolve images'),
};
async function fixture(t: TestContext): Promise<{ plan: Plan; api: Workload; client: Workload }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-values-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'compose.yaml'),
    JSON.stringify({
      services: {
        api: { image: 'api', ports: [{ target: 8080, app_protocol: 'http' }] },
        client: { image: 'client', depends_on: ['api'] },
      },
    }),
  );
  const plan = await compilePlan({ tree: root });
  const api = plan.workloads.find((w) => w.id === 'api'),
    client = plan.workloads.find((w) => w.id === 'client');
  assert.ok(api && client);
  return { plan, api, client };
}

void test('runtime distinguishes private addresses, published ports and listener origins', async (t) => {
  const { plan, api, client } = await fixture(t);
  const local = { host: '127.0.0.1', port: 41000 },
    web = { ...local, port: 41001, origin: 'http://127.0.0.1:41001' };
  const values = runtimeValues(
    plan,
    new Map([['api', api]]),
    new Map([['api', [local, web]]]),
    new Map([['front', web]]),
  );
  const read = (phase: Reference['phase'], field: string, target = 'api') =>
    values.value(ref(phase, field, target), client, location);
  assert.equal(read('hostEndpoint', 'host'), local.host);
  assert.equal(read('hostEndpoint', 'port'), local.port);
  assert.equal(read('hostEndpoint', 'hostPort'), local.port);
  assert.equal(read('hostEndpoint', 'origin'), web.origin);
  assert.equal(read('listener', 'origin', 'front'), web.origin);
  assert.equal(read('containerEndpoint', 'host'), 'api');
  assert.equal(read('containerEndpoint', 'port'), 8080);
  assert.equal(read('containerEndpoint', 'origin'), 'http://api:8080');
  api.ports = [];
  assert.equal(read('containerEndpoint', 'host'), 'api');
  for (const phase of ['containerEndpoint', 'hostEndpoint', 'listener'] as const) {
    assert.throws(() => read(phase, 'origin', 'absent'), { code: 'RESOURCE_MISSING' });
    assert.throws(() => read(phase, 'other'), { code: 'RESOURCE_MISSING' });
  }
  assert.throws(() => read('listener', 'bad', 'front'), { code: 'RESOURCE_MISSING' });
});

void test('input selection and fixture exports preserve typed falsy values and redact secret material', async (t) => {
  const { plan, api } = await fixture(t);
  plan.inputs['cfg'] = { type: 'file', location, values: [], default: 'config.json' };
  plan.inputs['choice'] = { type: 'boolean', location, values: [], value: false, default: true };
  api.outputValues = { flag: { sensitive: false, location, value: ref('fixture', 'flag') } };
  const values = runtimeValues(
    plan,
    new Map([['api', api]]),
    new Map(),
    new Map(),
    new Map([['api', { flag: false }]]),
    undefined,
    new Map([
      ['key', 'test-only'],
      ['empty', ''],
    ]),
  );
  const read = (phase: Reference['phase'], field: string) => values.value(ref(phase, field), api, location);
  assert.equal(read('input', 'cfg'), join(plan.inventory.tree.root, 'config.json'));
  assert.equal(read('input', 'choice'), false);
  assert.equal(read('output', 'flag'), false);
  assert.equal(read('secret', 'key'), 'test-only');
  assert.equal(read('secret', 'empty'), '');
  assert.ok(values.secrets.includes('test-only'));
  assert.ok(!values.secrets.includes(''));
  assert.throws(() => read('secret', 'unknown'), { code: 'SECRET_MISSING' });
  for (const phase of ['input', 'environment', 'output', 'fixture'] as const)
    assert.throws(() => read(phase, 'missing'), { code: 'RESOURCE_MISSING' });
  assert.equal(
    values.value(
      ref('environment', 'OK'),
      { ...api, environment: [{ key: 'OK', location, value: ref('input', 'choice') }] },
      location,
    ),
    false,
  );
  assert.throws(() => values.argv([{ kind: 'literal', type: 'string', value: 'bad\0arg' }], api), {
    code: 'RUN_UNSUPPORTED',
  });
  assert.deepEqual(references('plain'), []);
});

void test('container jobs cannot serve live endpoints and require observable state', async (t) => {
  const { plan, api, client } = await fixture(t);
  const runtime = {...engine}; const prepare = () => prepareRuntime(plan, [], runtime);
  assert.throws(() => prepareRuntime(plan, []), /Docker socket/);
  const edge = client.dependencies[0];
  assert.ok(edge);
  edge.condition = 'healthy';
  assert.throws(prepare, /readiness probe/);
  edge.condition = 'completedSuccessfully';
  assert.throws(prepare, /report workload state/);
  runtime.capabilities = () => ['state'];
  assert.throws(prepare, /one-shot container/);
  api.ports = [];
  client.argvData = [ref('hostEndpoint', 'origin')];
  assert.throws(prepare, /one-shot or skipped/);
  client.argvData = [];
  assert.deepEqual([...prepare().completed], ['api']);
  api.role = 'job';
  edge.condition = 'started';
  assert.ok(prepare().completed.has('api'));
  plan.inputs['file'] = { type: 'file', location, values: [], default: 'a' };
  client.argvData = [ref('input', 'file')];
  assert.throws(prepare, /host file input/);
});

void test('route checks and native command grants run before resource allocation', async (t) => {
  const { plan, api } = await fixture(t);
  const pin = {
    id: 'api',
    phase: 'native',
    path: process.execPath,
    device: '1',
    inode: '1',
    owner: 1,
    sha256: '0'.repeat(64),
  };
  const prepare = () => prepareRuntime(plan, [pin], engine);
  const route = { id: 'route', location, listener: 'front', match: { kind: 'exact' as const, path: '/' } };
  plan.routes = [{ ...route, target: undefined, reject: 404 }];
  assert.equal(prepare().order.length, 2);
  plan.routes = [{ ...route, target: 'missing' }];
  assert.throws(prepare, /gateway route/);
  plan.routes = [{ ...route, target: 'api' }];
  api.ports = [];
  assert.throws(prepare, /gateway route/);
  api.run = 'native';
  assert.throws(prepare, /gateway route/);
  plan.routes = [];
  api.endpoint = { bind: '::1', protocol: 'tcp', port: 'auto' };
  assert.throws(prepare, /Native endpoints/);
  api.endpoint = { bind: '127.0.0.1', protocol: 'tcp', port: 8000 };
  assert.throws(prepare, /Native endpoints/);
  api.endpoint = { bind: '127.0.0.1', protocol: 'udp', port: 'auto' };
  assert.throws(prepare, /Native endpoints/);
  api.role = 'job';
  assert.throws(prepare, /native job/);
  delete api.endpoint;
  api.outputValues = { flag: { sensitive: false, location, value: ref('fixture', 'flag') } };
  assert.throws(prepare, /Fixture exports/);
  api.role = 'long-running';
  api.environment = [
    { key: 'HOME', action: 'keep', origin: { kind: 'overlay' }, location, rule: { priority: 'exact', location } },
  ];
  assert.throws(prepare, /runtime-managed/);
});
