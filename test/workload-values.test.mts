import assert from 'node:assert/strict';
import test from 'node:test';
import type { Overlay } from '../src/plan/config.ts';
import type { SourceRow, Work } from '../src/plan/contracts.ts';
import type { OverlayData, Profile, Scalar, Service } from '../src/plan/overlay.ts';
import { compileInputs, valueCompiler } from '../src/plan/values.ts';
import { classifyWorkload, createInventory, isSelected, needList, planProfiles } from '../src/plan/workloads.ts';
import type { Tree } from '../src/tree.ts';

const file = 'sandbox.yaml';
const location = { file, path: 'services.client' };
function overlay(data: OverlayData): Overlay {
  return { file, data, version: 'sandbox/v1alpha2', at: (...keys) => ({ file, path: keys.join('.') }) };
}
function workload(id: string, run: Work['run']): Work {
  return {
    id,
    run,
    location,
    role: 'long-running',
    origin: 'overlay',
    active: true,
    rule: undefined,
    reason: undefined,
    replacement: undefined,
    locations: () => location,
    dependencies: [],
    references: [],
    ports: [],
    storage: [],
    environment: [],
    replaced: [],
  };
}
const invalid = { code: 'INVALID_REFERENCE', location };
const mismatch = { code: 'REFERENCE_TYPE', location };
const ref = (path: string): string => '$' + '{' + path + '}';

void test('input validation reports the exact declaration or selection that failed', async () => {
  const cfg = overlay({ inputs: { port: { type: 'port', values: [1, 65535], default: 1 } } });
  const opts = { profileInputs: { port: 2 }, profileName: 'dev' };
  const read = await compileInputs(cfg, '.', { ...opts, cliInputs: new Map([['port', '65535']]) });
  assert.equal(read.get('port')?.value, 65535);
  assert.equal(read.get('port')?.default, 1);
  const fail = (path: string) => ({ code: 'INVALID_INPUT', location: { file, path } });
  await assert.rejects(compileInputs(cfg, '.', opts), fail('profiles.dev.inputs.port'));
  await assert.rejects(compileInputs(cfg, '.', { profileInputs: { port: 0 } }), fail('inputs.port'));
  await assert.rejects(compileInputs(overlay({}), '.', { cliInputs: new Map([['other', 'x']]) }), fail('inputs'));
  await assert.rejects(
    compileInputs(overlay({ inputs: { x: { type: 'port', values: [80], default: 81 } } }), '.'),
    fail('inputs.x.default'),
  );
  await assert.rejects(
    compileInputs(overlay({ inputs: { x: { type: 'port', values: [80, 65536] } } }), '.'),
    fail('inputs.x.values.1'),
  );
});

void test('URL literals and managed URL templates obey distinct domain constraints', async () => {
  const inputs = await compileInputs(
    overlay({ inputs: { base: { type: 'url', default: 'https://example.test/' } } }),
    '.',
  );
  const { compile, argv } = valueCompiler(new Map(), inputs, new Set(['front']), new Set());
  const url = (v: Scalar) => compile(v, null, location, { expected: 'url' });
  const origin = ref('listeners.front.origin');
  for (const v of [
    7,
    'invalid',
    'ftp://example.test',
    'http://u:p@example.test',
    origin + '//other',
    origin + '/\\other',
    origin + ref('inputs.base'),
    ref('inputs.base') + '/path',
  ])
    assert.throws(() => url(v), mismatch);
  assert.equal(url(origin + '/path').kind, 'template');
  assert.equal(url('http://example.test').kind, 'literal');
  assert.equal(url(ref('inputs.base')).kind, 'reference');
  for (const v of ['$ENV', '$ENV' + origin, origin + '$ENV', ref('listeners.absent.origin')]) {
    assert.throws(() => url(v), invalid);
  }
  assert.throws(() => compile(origin, null, location, { expected: 'port' }), mismatch);
  assert.throws(() => argv(['  '], null, () => location), { code: 'INVALID_COMMAND', location });
  assert.throws(() => argv([origin], null, () => location), invalid);
  assert.equal(
    argv(undefined, null, () => location),
    undefined,
  );
});

void test('generated values, external secrets and passwords require an eligible consumer', () => {
  const { compile } = valueCompiler(new Map(), new Map(), new Set(), new Set(['dev']), { generated: true });
  const caller = workload('client', 'native');
  for (const key of ['generated.session', 'secrets.API_KEY']) {
    const value = ref(key);
    assert.throws(() => compile(value, null, location), invalid);
    assert.throws(() => compile(value, caller, location, { inputsOnly: true }), invalid);
    assert.throws(() => compile(value, caller, location, { output: true }), invalid);
    assert.equal(compile(value, caller, location).kind, 'reference');
  }
  const password = ref('identities.dev.password');
  assert.throws(() => compile(password, caller, location), invalid);
  assert.equal(compile(password, caller, location, { identityPassword: true }).kind, 'reference');
  assert.throws(() => compile(ref('identities.missing.email'), caller, location), invalid);
  assert.throws(
    () => compile(ref('fixture.id'), caller, location, { inputsOnly: true, output: true, expected: 'number' }),
    invalid,
  );
  assert.equal(compile(ref('fixture.id'), caller, location, { output: true, expected: 'number' }).type, 'number');
});

void test('service replacement preserves the logical dependency and separates host and private ports', () => {
  const client = workload('client', 'container');
  const logical = workload('login', 'fake');
  const provider = workload('issuer', 'native');
  const api = workload('api', 'container');
  const plans = new Map([client, logical, provider, api].map((row) => [row.id, row]));
  const { compile } = valueCompiler(plans, new Map(), new Set(['front']), new Set());
  const read = (path: string, caller: Work) => compile(ref(path), caller, location);
  assert.throws(() => read('services.login.port', client), invalid);
  logical.replacement = provider.id;
  provider.endpoint = { protocol: 'tcp', port: 8080, scheme: 'http' };
  provider.outputs = { cert: { type: 'file', from: ref('fixture.cert') } };
  for (const key of [
    'services.login.port',
    'services.login.outputs.cert',
    'listeners.front.port',
    'services.absent.host',
  ]) {
    assert.throws(() => read(key, client), invalid);
  }
  const origin = read('services.login.origin', provider);
  assert.ok(origin.kind === 'reference');
  assert.equal(origin.target, 'issuer');
  assert.equal(origin.phase, 'hostEndpoint');
  assert.deepEqual(
    provider.references.map((edge) => edge.target),
    ['login'],
  );
  read('services.issuer.port', provider);
  assert.equal(provider.references.length, 1);
  assert.equal(read('services.api.host', client).kind, 'reference');
  assert.throws(() => read('services.api.port', client), invalid);
  api.ports.push({ target: 3000, protocol: 'tcp', bind: '127.0.0.1', published: 'auto', location });
  assert.throws(() => read('services.api.hostPort', client), invalid);
  assert.throws(() => read('services.api.origin', client), invalid);
  assert.equal(read('services.api.port', client).domain, 'port');
  assert.throws(() => needList(['api', { target: 'api' }], (i) => ({ file, path: String(i) })), {
    code: 'INVALID_DEPENDENCY',
    location: { file, path: '1' },
  });
});

const tree: Tree = { kind: 'directory', root: process.cwd() };
const base = overlay({ source: { kind: 'overlay' }, services: { api: { run: 'native', argv: ['app'] } } });
void test('profile selection reports stale selectors, conflicts and unresolved source profiles', async () => {
  await assert.rejects(createInventory(tree, base, 'compose.yaml', {}), { code: 'INVALID_ARGUMENT' });
  const [inventory] = await createInventory(tree, base, undefined, {});
  const [api] = inventory.workloads;
  assert.ok(api);
  api.profile.anyOf = ['optional'];
  const select = (dev: Profile) => planProfiles(overlay({ profiles: { dev } }), inventory, 'dev').selected;
  for (const dev of [
    { sourceProfiles: ['missing'] },
    { omit: ['old'] },
    { include: ['old'] },
    { include: ['api'], omit: ['api'] },
  ]) {
    assert.throws(() => select(dev), { code: 'INVALID_PROFILE' });
  }
  assert.throws(() => planProfiles(base, inventory, 'missing'), { code: 'INVALID_PROFILE' });
  assert.equal(isSelected(api, select({ sourceProfiles: ['optional'] })), true);
  assert.equal(isSelected(api, select({ sourceProfiles: ['optional'], omit: ['api'] })), false);
  assert.equal(isSelected(api, select({ include: ['api'] })), true);
  const direct = new Map([
    ['dev', { name: 'dev', positive: true, directServices: ['old'], directJobs: null, inputs: {}, routes: {} }],
  ]);
  for (const services of [['old'], { old: {} }]) {
    assert.throws(() => planProfiles(overlay({ profiles: { dev: { services } } }), inventory, 'dev', direct), {
      code: 'INVALID_PROFILE',
    });
  }
  api.profile.anyOf = ['$NAME'];
  assert.throws(() => planProfiles(base, inventory), { code: 'UNRESOLVED_SOURCE', location: api.location });
});

void test('runner overrides replace inherited fields and reject ambiguous publications', async () => {
  const [inventory] = await createInventory(tree, base, undefined, {});
  const [api] = inventory.workloads;
  assert.ok(api);
  const port = { target: 8080, protocol: 'tcp', location };
  const source: SourceRow = {
    ...api,
    image: 'app:1',
    ports: [port],
    dependencies: needList(['db'], () => location),
  };
  const classify = (change: Partial<SourceRow>, service: Service = {}) =>
    classifyWorkload(
      { ...source, ...change },
      'compose',
      overlay({ services: { api: service } }),
      'compose-local',
      tree,
      new Set(),
    );
  const native = await classify({}, { run: 'native', argv: ['app'], replaceNeeds: [] });
  assert.deepEqual(native.dependencies, []);
  assert.ok(native.replaced.some((item) => item.field === 'image'));
  assert.ok(native.replaced.some((item) => item.field === 'ports'));
  const merged = await classify({}, { needs: [{ target: 'db', required: false }, 'cache'] });
  assert.deepEqual(
    merged.dependencies.map((row) => [row.target, row.required]),
    [
      ['db', false],
      ['cache', true],
    ],
  );
  await assert.rejects(classify({ image: 'https://bad' }), { code: 'INVALID_IMAGE' });
  await assert.rejects(classify({ image: '$IMAGE' }), { code: 'UNRESOLVED_SOURCE' });
  await assert.rejects(classify({ build: { context: '$ROOT' } }), { code: 'UNRESOLVED_SOURCE' });
  await assert.rejects(classify({}, { run: 'native', workload: { image: 'app' } }), {
    code: 'INVALID_RUNNER_FIELD',
  });
  await assert.rejects(classify({}, { endpoint: { port: 'auto' } }), { code: 'INVALID_ATTACHMENT' });
  for (const item of [
    { expression: '$PORT', location },
    { ...port, target: '$PORT' },
    { ...port, mode: '$MODE' },
    { ...port, name: '$NAME' },
    { ...port, appProtocol: '$APP' },
    { ...port, published: '$HOST' },
  ]) {
    await assert.rejects(classify({ ports: [item] }), { code: 'UNRESOLVED_SOURCE' });
  }
  for (const item of [
    { ...port, mode: 'ingress' },
    { ...port, hostIp: '0.0.0.0' },
  ]) {
    await assert.rejects(classify({ ports: [item] }), { code: 'UNSAFE_ATTACHMENT' });
  }
  const mapped = await classify({ ports: [{ ...port, hostIp: '::1' }] });
  assert.equal(mapped.ports[0]?.bind, '::1');
  assert.equal(mapped.ports[0]?.published, 'auto');
});

void test('volume targets are normalized before checking overlap, reserved paths and declarations', async () => {
  const [inventory] = await createInventory(tree, base, undefined, {});
  const [api] = inventory.workloads;
  assert.ok(api);
  const mount = { source: 'data', target: '/app//state/' };
  const classify = (service: Service) =>
    classifyWorkload(
      { ...api, image: 'app:1', storage: [{ ...mount, kind: 'volume', readOnly: false, location }] },
      'compose',
      overlay({ services: { api: service } }),
      'compose-local',
      tree,
      new Set(),
    );
  await assert.rejects(classify({}), { code: 'INVALID_ATTACHMENT' });
  for (const target of ['/', '/app/../state', '/var//run/docker.sock', '/app/state', 'relative']) {
    await assert.rejects(classify({ storage: [mount, { ...mount, target }] }), { code: 'UNSAFE_ATTACHMENT' });
  }
  await assert.rejects(classify({ storage: [mount], mount: { path: '.', target: '/app' } }), {
    code: 'UNSAFE_MOUNT',
  });
  const result = await classify({ storage: [mount] });
  assert.equal(result.storage[0]?.target, '/app/state');
  assert.equal(result.storage[0]?.lifetime, 'run');
});
