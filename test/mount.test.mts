import type { TestContext } from 'node:test';
import type { Data } from '../src/compose/yaml.ts';
import type { WorkloadRequest, WorkloadIntent } from '../src/run/docker-contracts.ts';
import { DiscoveryError } from '../src/errors.ts';
import { inertRun } from './fixtures/inert-run.ts';
import { field, json, objectField, present, textField } from './json.mts';

type Fixture = Awaited<ReturnType<typeof fixture>>;
interface Recorded { method: string; path: string; body?: Data }
interface Item { group: string; labels: Data; state: string; body: Data; ports?: Data[] }
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compilePlan } from '../src/plan/compiler.ts';
import { planReport } from '../src/plan/report.ts';
import { containerLauncher } from '../src/run/containers.ts';
import { checkIntent, dockerEngineOptions, planIntent } from '../src/run/docker-intents.ts';
import { dockerBackend } from '../src/run/docker.ts';
import { prepareRuntime } from '../src/run/preflight.ts';
import { engineOptionErrors, requiredCapabilities, runtimeCapabilities, runtimeProviders, supports } from '../src/run/providers.ts';
import { downRun, superviseRun } from '../src/run/supervisor.ts';
import { runtimeValues } from '../src/run/values.ts';
import { checkTrust, enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { checkCapabilities } from '../src/wiring/index.ts';
import { FakeEngine } from './conformance/fakes.ts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const hex = (text: string) => createHash('sha256').update(text).digest('hex');
const name = 'workbench-run-11111111-1111-4111-8111-111111111111-44444444-4444-4444-8444-444444444444';
const marks = { 'io.sandbox.store': 's', 'io.sandbox.run': 'r', 'io.sandbox.generation': 'g', 'io.sandbox.object': 'o' };
const request = (extra: object = {}): WorkloadRequest => Object.assign<WorkloadRequest, object>({
  kind: 'workload', name, marks, image: 'sha256:' + 'a'.repeat(64), argv: ['serve'], env: { LAMP: 'lit' },
  network: { id: 'b'.repeat(64), aliases: ['lamp'] }, mounts: [{ volume: name, target: '/data' }],
  endpoints: [{ target: 8080, protocol: 'tcp', host: '127.0.0.1', port: 'auto' }],
}, extra);
const web = { run: 'container', image: 'node:20', mount: { path: '.', target: '/workspace' }, argv: ['node', 'server.js'],
  endpoint: { port: 3000 } };

async function fixture(t: TestContext, services: object = { web }) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-mount-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const [tree, store, grantStore] = [join(base, 'tree'), join(base, 'runs'), join(base, 'grants')];
  await Promise.all([tree, store, grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  await mkdir(join(tree, 'app'));
  const authority = { launcher, grantStore };
  const overlay = (value: object) => writeFile(join(tree, 'sandbox.yaml'),
    JSON.stringify({ apiVersion: 'sandbox/v1alpha2', source: { kind: 'detected' }, services: value }, null, 2));
  const enroll = async () => enrollTrust({ tree }, authority, (await reviewTrust({ tree }, authority)).reviewId);
  await overlay(services);
  return { base, tree, store, authority, overlay, enroll };
}

// A daemon that answers what the adapter asks while it creates, starts and removes one run.
async function recordingDaemon(t: TestContext, base: string) {
  const socket = join(base, 's');
  const objects = new Map<string, Item>();
  const requests: Recorded[] = [];
  let created = 0;
  const server = createServer(async (incoming, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) { assert.ok(Buffer.isBuffer(chunk)); chunks.push(chunk); }
    const body = chunks.length ? json(Buffer.concat(chunks).toString()) : undefined;
    assert.ok(incoming.url && incoming.method);
    const url = new URL(incoming.url, 'http://daemon.invalid');
    requests.push({ method: incoming.method, path: decodeURIComponent(incoming.url), ...(body !== undefined && { body }) });
    const reply = (status: number, value?: object) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(value === undefined ? undefined : JSON.stringify(value));
    };
    const [, group, id, action] = url.pathname.replace('/v1.48', '').split('/').map(decodeURIComponent);
    if (group === 'info') return reply(200, { OSType: 'linux', ServerVersion: '28.0.0', OperatingSystem: 'Docker Desktop', ID: 'daemon' });
    assert.ok(group && id);
    if (group === 'images') return reply(200, { Id: 'sha256:' + hex(id), Os: 'linux', Config: { Volumes: {} } });
    if (incoming.method === 'POST' && id === 'create') {
      assert.ok(body);
      const made = group === 'volumes' ? textField(body, 'Name') : hex('object-' + ++created);
      objects.set(made, { group, labels: field(body, 'Labels'), state: 'created', body });
      return reply(201, { Id: made });
    }
    if (group === 'containers' && id === 'json') {
      const wanted = textField(json(present(url.searchParams.get('filters'))), 'id', 0);
      const item = objects.get(wanted);
      return reply(200, item?.group === 'containers' ? [{ Id: wanted, Labels: item.labels, State: item.state, Ports: item.ports ?? [] }] : []);
    }
    const item = objects.get(id);
    if (item?.group !== group) return reply(404, { message: 'absent' });
    if (action === 'start') {
      Object.assign(item, { state: 'running', ports: Object.keys(objectField(item.body, 'HostConfig', 'PortBindings')).map((key, index) =>
        ({ PrivatePort: Number(key.split('/')[0]), Type: key.split('/')[1], IP: '127.0.0.1', PublicPort: 30_000 + index })) });
      return reply(204);
    }
    if (action === 'stop') return reply(204);
    if (incoming.method === 'DELETE') return (objects.delete(id), reply(204));
    return reply(200, { Id: id, Name: id, Labels: item.labels });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return { socket, requests, objects };
}

// Starts the plan's containers against a recording daemon, through the grant, as a run does.
async function run(t: TestContext, f: Fixture, between = async () => {}) {
  const daemon = await recordingDaemon(t, f.base);
  // Opened as the wiring opens it, so the engine states its capabilities.
  const engine = runtimeProviders.get('docker').open({ socket: daemon.socket });
  assert.ok('images' in engine);
  type Inputs = Parameters<typeof prepareRuntime>;
  const preflight = (plan: Inputs[0], executables: Inputs[1], mounts: Inputs[3]) => prepareRuntime(plan, executables, engine, mounts);
  let journal;
  try {
    ({ record: journal } = await superviseRun({ tree: f.tree }, f.authority, { store: f.store, engine, preflight }, async ({ plan, run: live }) => {
      const workloads = plan.workloads.filter(({ active, run: runner }) => active && runner === 'container');
      const prepared = preflight(plan, [], (await checkTrustMounts(f)));
      const values = runtimeValues(plan, new Map(workloads.map((workload) => [workload.id, workload])), new Map());
      const containers = containerLauncher(live, engine, values, undefined, prepared.mounts);
      await containers.prepare(workloads);
      await between();
      for (const workload of workloads) await containers.start(workload);
    }));
    const sent = structuredClone(daemon.requests);
    assert.deepEqual((await downRun({ store: f.store, tree: f.tree, id: journal.id, engine })).issues, []);
    assert.equal(daemon.objects.size, 0);
    return { sent, journal };
  } finally {
    engine.close();
  }
}

// The mounts as the approved grant names them: one row per granted tree mount.
async function checkTrustMounts(f: Fixture) {
  const report = await checkTrust({ tree: f.tree }, f.authority);
  return report.capabilities.filter(({ kind, scope }) => kind === 'mount' && scope['kind'] === 'tree')
    .map(({ id, scope }) => {
      const source = scope['host'], target = scope['target'];
      assert.ok(typeof source === 'string' && typeof target === 'string');
      return { id: present(id), source, target };
    });
}

void test('the overlay asks for one read-only mount of a tree directory, and the plan and the review say so', async (t) => {
  const f = await fixture(t);
  const plan = await compilePlan({ tree: f.tree });
  const workload = present(plan.workloads[0]);
  const { location, ...mount } = present(workload.mount);
  assert.deepEqual(mount, { kind: 'tree', path: '.', target: '/workspace', readOnly: true });
  assert.equal(location.file, 'sandbox.yaml');
  assert.deepEqual(plan.capabilities.containers[0]?.mount, workload.mount);
  assert.deepEqual(requiredCapabilities(plan).filter(({ capability }) => capability === 'mount'), [{ capability: 'mount', workload: 'web' }]);
  assert.deepEqual(planReport(plan, true).workloads[0]?.mount, workload.mount);
  // The review shows the real directory. A grant for this checkout says nothing about another.
  const review = await reviewTrust({ tree: f.tree }, f.authority);
  assert.deepEqual(review.capabilities.filter(({ kind }) => kind === 'mount').map(({ id, scope }) => [id, scope]),
    [['web', { kind: 'tree', host: f.tree, target: '/workspace', readOnly: true }]]);

  // A subdirectory is named as written.
  await f.overlay({ web: { ...web, mount: { path: 'app', target: '/srv/app' } } });
  assert.deepEqual((await compilePlan({ tree: f.tree })).workloads[0]?.mount?.path, 'app');

  // Nothing outside the tree, nothing through a link, nothing writable, nothing beside a build or under a volume.
  await symlink(f.base, join(f.tree, 'out'));
  await symlink(join(f.tree, 'app'), join(f.tree, 'alias'));
  await writeFile(join(f.tree, 'file.txt'), 'text');
  await writeFile(join(f.tree, 'compose.yaml'), 'services:\n  kiln:\n    image: busybox:1\n    volumes: ["heat:/workspace/cache"]\n');
  const refused = [
    [{ path: '..', target: '/w' }, 'PATH_OUTSIDE_TREE'], [{ path: '../grants', target: '/w' }, 'PATH_OUTSIDE_TREE'],
    [{ path: '/etc', target: '/w' }, 'INVALID_PATH'], [{ path: f.tree, target: '/w' }, 'INVALID_PATH'],
    [{ path: 'out', target: '/w' }, 'PATH_OUTSIDE_TREE'], [{ path: 'alias', target: '/w' }, 'UNSAFE_MOUNT'],
    [{ path: 'app/../alias', target: '/w' }, 'UNSAFE_MOUNT'], [{ path: 'absent', target: '/w' }, 'PATH_NOT_FOUND'],
    [{ path: 'file.txt', target: '/w' }, 'PATH_NOT_FOUND'], [{ path: '${inputs.dir}', target: '/w' }, 'INVALID_PATH'],
    [{ path: '.', target: 'relative' }, 'INVALID_OVERLAY'], [{ path: '.', target: '/' }, 'INVALID_OVERLAY'],
    [{ path: '.', target: '/w/../etc' }, 'INVALID_OVERLAY'],
    [{ path: '.', target: '/w/./x' }, 'INVALID_OVERLAY'], [{ path: '.', target: '/proc' }, 'INVALID_OVERLAY'],
    [{ path: '.', target: '/etc/app' }, 'INVALID_OVERLAY'], [{ path: '.', target: '/var/run/x' }, 'INVALID_OVERLAY'],
    [{ path: '.', target: '/w:rw' }, 'INVALID_OVERLAY'], [{ path: '.', target: '/w', readOnly: false }, 'INVALID_OVERLAY'],
    [{ path: '.', target: '/w', mode: 'rw' }, 'INVALID_OVERLAY'], [{ path: '.' }, 'INVALID_OVERLAY'],
    [[{ path: '.', target: '/w' }, { path: 'app', target: '/x' }], 'INVALID_OVERLAY'],
  ];
  for (const [value, code] of refused) {
    await f.overlay({ web: { ...web, mount: value } });
    await assert.rejects(compilePlan({ tree: f.tree }), { code }, JSON.stringify(value));
  }
  await f.overlay({ web: { ...web, image: undefined, build: { context: 'app' } } });
  await assert.rejects(compilePlan({ tree: f.tree }), (error) => error instanceof DiscoveryError && typeof error.code === 'string' && ['UNSAFE_MOUNT', 'INVALID_OVERLAY'].includes(error.code));
  await f.overlay({ web: { ...web, run: 'native', image: undefined } });
  await assert.rejects(compilePlan({ tree: f.tree }), { code: 'INVALID_RUNNER_FIELD' });
});

void test('Docker turns a granted mount into exactly one read-only bind, and refuses every other host path', async () => {
  const plain = planIntent(request());
  const mount = { source: '/work/tree', target: '/workspace' };
  const intent = planIntent(request({ mount }));
  assert.ok(intent.kind === 'workload' && plain.kind === 'workload');
  assert.ok('Mounts' in intent.body.HostConfig && 'Mounts' in plain.body.HostConfig);
  const mountsOf = (item: WorkloadIntent) => {
    assert.ok('Mounts' in item.body.HostConfig);
    return item.body.HostConfig.Mounts;
  };
  assert.deepEqual(intent.mount, mount);
  assert.deepEqual(intent.body.HostConfig.Mounts, [
    { Type: 'volume', Source: name, Target: '/data', ReadOnly: false, VolumeOptions: { NoCopy: false } },
    { Type: 'bind', Source: '/work/tree', Target: '/workspace', ReadOnly: true },
  ]);
  assert.equal(intent.body.WorkingDir, '/workspace');
  // Nothing else moves, and a request without a mount is as before, with no working directory at all.
  const { Mounts, ...host } = intent.body.HostConfig;
  const { HostConfig, WorkingDir, ...body } = intent.body;
  const { Mounts: plainMounts, ...plainHost } = plain.body.HostConfig;
  const { HostConfig: ignored, ...plainBody } = plain.body;
  assert.deepEqual([host, body, plainMounts], [plainHost, plainBody, [present(Mounts)[0]]]);
  assert.ok(!('mount' in plain) && !('WorkingDir' in plain.body) && !('Binds' in intent.body.HostConfig));
  assert.equal(checkIntent(intent), intent);

  const hostile = [
    { source: '/', target: '/host' }, { source: '/work/tree', target: '/' }, { source: 'work/tree', target: '/w' },
    { source: '/work/../etc', target: '/w' }, { source: '/work/tree/', target: '/w' }, { source: '/work//tree', target: '/w' },
    { source: '/work/tree', target: 'w' }, { source: '/work/tree', target: '/w/../etc' }, { source: '/work/tree', target: '/w:rw' },
    { source: '/work/tree', target: '/w,readonly=false' }, { source: '/work/tree:/host:rw', target: '/w', extra: 1 },
    { source: '/var/run/docker.sock', target: '/w' }, { source: '/run/docker.sock', target: '/w' }, { source: '/work/engine.sock', target: '/w' },
    { source: '/proc', target: '/w' }, { source: '/sys/fs', target: '/w' }, { source: '/dev', target: '/w' }, { source: '/etc', target: '/w' },
    { source: '/work/tree', target: '/proc' }, { source: '/work/tree', target: '/etc/passwd' }, { source: '/work/tree', target: '/dev/shm' },
    { source: '/work/tree', target: '/w', readOnly: false }, { source: '/work/tree', target: '/w', propagation: 'shared' },
    { source: '/work/tree', target: '/w', type: 'volume' }, { source: '/work/tree\n/etc', target: '/w' },
    { source: '/work/tree', target: '/data' }, { source: '/work/tree', target: '/dat\u0000a' }, { source: ['/work/tree'], target: '/w' },
    [mount, { source: '/etc', target: '/host' }], [mount], '/work/tree:/w', null, true,
  ];
  for (const value of hostile) assert.throws(() => planIntent(request({ mount: value })), { code: 'ENGINE_REQUEST' }, JSON.stringify(value));
  // A volume inside the mounted directory would hide part of it, or be written through it.
  assert.throws(() => planIntent(request({ mount: { source: '/work/tree', target: '/data' } })), { code: 'ENGINE_REQUEST' });
  assert.throws(() => planIntent(request({ mount, mounts: [{ volume: name, target: '/workspace/node_modules' }] })), { code: 'ENGINE_REQUEST' });
  // The run volumes stay volumes by exact ID.
  for (const mounts of [[{ volume: '/etc', target: '/host' }], [{ volume: name, target: '/data', bind: '/etc' }]]) {
    assert.throws(() => planIntent(request({ mount, mounts })), { code: 'ENGINE_REQUEST' });
  }

  // Engine options are not a second way in.
  assert.ok(!Object.keys(dockerEngineOptions.properties).some((key) => /mount|bind|volume|workingdir/i.test(key)));
  for (const options of [{ mount }, { mounts: [mount] }, { binds: ['/:/host'] }, { Binds: ['/work/tree:/w'] }, { workingDir: '/' },
    { tmpfs: { '/workspace': {} }, volumes: ['/etc:/etc'] }]) {
    assert.notEqual(engineOptionErrors(runtimeProviders.get('docker'), options), null, JSON.stringify(options));
    assert.throws(() => planIntent(request({ mount, engineOptions: options })), { code: 'ENGINE_OPTIONS' });
  }

  // A forged intent is refused before anything is sent: the bind must be the one its own `mount` names.
  const change = (base: WorkloadIntent, edit: (copy: WorkloadIntent) => void) => {
    const copy = structuredClone(base);
    edit(copy);
    return copy;
  };
  const forged = [
    change(intent, (copy) => { Object.assign(present(mountsOf(copy)[1]), { ReadOnly: false }); }),
    change(intent, (copy) => { Reflect.deleteProperty(present(mountsOf(copy)[1]), 'ReadOnly'); }),
    change(intent, (copy) => { Object.assign(present(mountsOf(copy)[1]), { Source: '/' }); }),
    change(intent, (copy) => { Object.assign(present(mountsOf(copy)[1]), { Source: '/work' }); }),
    change(intent, (copy) => { Object.assign(present(mountsOf(copy)[1]), { Target: '/data' }); }),
    change(intent, (copy) => { Object.assign(present(mountsOf(copy)[1]), { BindOptions: { Propagation: 'rshared' } }); }),
    change(intent, (copy) => { mountsOf(copy).push({ Type: 'bind', Source: '/etc', Target: '/host', ReadOnly: true }); }),
    change(intent, (copy) => { mountsOf(copy).push(present(mountsOf(copy)[1])); }),
    change(intent, (copy) => { mountsOf(copy)[0] = { Type: 'bind', Source: '/etc', Target: '/data', ReadOnly: true }; }),
    change(intent, (copy) => { Object.assign(present(mountsOf(copy)[1]), { Type: 'npipe' }); }),
    change(intent, (copy) => { Object.assign(copy.body.HostConfig, { Binds: ['/work/tree:/workspace:rw'] }); }),
    change(intent, (copy) => { Object.assign(copy.body.HostConfig, { VolumesFrom: ['other'] }); }),
    change(intent, (copy) => { Object.assign(present(copy.mount), { source: '/' }); }),
    change(intent, (copy) => { copy.mount = { source: '/etc', target: '/workspace' }; }),
    change(intent, (copy) => { Object.assign(present(copy.mount), { readOnly: false }); }),
    change(intent, (copy) => { delete copy.mount; }),
    change(intent, (copy) => { Object.assign(copy.body, { WorkingDir: '/' }); }),
    change(intent, (copy) => { Object.assign(copy.body, { Volumes: { '/workspace': {} } }); }),
    // Without a mount of its own, an intent holds no bind and no working directory.
    change(plain, (copy) => { mountsOf(copy).push({ Type: 'bind', Source: '/work/tree', Target: '/workspace', ReadOnly: true }); }),
    change(plain, (copy) => { copy.mount = mount; }),
    change(plain, (copy) => { Object.assign(copy.body, { WorkingDir: '/data' }); }),
  ];
  const engine = dockerBackend(join(tmpdir(), 'sbx-no-such-socket'));
  try {
    for (const copy of forged) {
      assert.throws(() => checkIntent(copy), { code: 'ENGINE_REQUEST' }, JSON.stringify(copy).slice(0, 400));
      await assert.rejects(engine.create(copy), { code: 'ENGINE_REQUEST' });
    }
    await assert.rejects(engine.create(intent), { code: 'ENGINE_UNAVAILABLE' });
  } finally {
    engine.close();
  }
});

void test('a mount needs the engine to say it can, and nothing else implies it', async (t) => {
  assert.ok(runtimeCapabilities.includes('mount'));
  assert.ok(runtimeProviders.get('docker').capabilities.includes('mount'));
  assert.ok(!runtimeProviders.get('native').capabilities.includes('mount'));
  const fake = new FakeEngine();
  assert.deepEqual([supports(fake, 'mount'), supports(Object.assign({ type: 'fake' }, { create() {}, plan() {} }), 'mount'), supports(undefined, 'mount')], [false, false, false]);
  fake.capabilities = () => ['containers', 'networks', 'images', 'mount'];
  assert.equal(supports(fake, 'mount'), true);

  const f = await fixture(t);
  const plan = await compilePlan({ tree: f.tree });
  const instance = { name: 'desk', type: 'fake' };
  const bound = (capabilities: string[]) => ({ runtime: { instance, capabilities }, processes: { instance, capabilities: ['processes'] } });
  checkCapabilities(plan, bound(['containers', 'networks', 'images', 'publish', 'state', 'mount']));
  assert.throws(() => checkCapabilities(plan, bound(['containers', 'networks', 'images', 'publish', 'state', 'volumes'])),
    (error) => error instanceof DiscoveryError && typeof error.code === 'string' && error.code === 'PROVIDER_CAPABILITY' && /"desk" cannot provide "mount", which "web" needs/.test(error.message) &&
      error.location?.file === 'sandbox.yaml');
  // The run checks again with the opened engine, after the grant.
  const granted = [{ id: 'web', source: f.tree, target: '/workspace' }];
  assert.throws(() => prepareRuntime(plan, [], new FakeEngine(), granted), { code: 'RUN_UNSUPPORTED' });
  assert.deepEqual([...prepareRuntime(plan, [], fake, granted).mounts], [['web', { source: f.tree, target: '/workspace' }]]);
});

void test('a mount that the grant does not name is refused, at preflight and again at the launcher', async (t) => {
  const f = await fixture(t);
  const plan = await compilePlan({ tree: f.tree });
  const engine = Object.assign(new FakeEngine(), { capabilities: () => ['containers', 'networks', 'images', 'publish', 'state', 'mount'] });
  const other = join(f.base, 'grants');
  for (const granted of [undefined, [], [{ id: 'other', source: f.tree, target: '/workspace' }], [{ id: 'web', source: other, target: '/workspace' }],
    [{ id: 'web', source: join(f.tree, 'app'), target: '/workspace' }], [{ id: 'web', source: f.tree, target: '/srv' }],
    [{ id: 'web', source: f.base, target: '/workspace' }]]) {
    assert.throws(() => prepareRuntime(plan, [], engine, granted), { code: 'TRUST_MOUNT' }, JSON.stringify(granted));
  }

  // Enrolled without the mount, then the overlay asks for one: the old grant does not cover it.
  const { mount, ...bare } = web;
  await f.overlay({ web: bare });
  await f.enroll();
  assert.deepEqual(await checkTrustMounts(f), []);
  await f.overlay({ web });
  await assert.rejects(checkTrust({ tree: f.tree }, f.authority), (error) => error instanceof DiscoveryError && typeof error.code === 'string' && /^TRUST_/.test(error.code));
  let reached = false;
  await assert.rejects(superviseRun({ tree: f.tree }, f.authority, { store: f.store, engine }, async () => { reached = true; }),
    (error) => error instanceof DiscoveryError && typeof error.code === 'string' && /^TRUST_/.test(error.code));
  assert.deepEqual([reached, engine.mutations, engine.objects.size], [false, [], 0]);

  // A launcher that was handed no grant sends no host path, whatever the plan says.
  const calls: string[] = [];
  const live = inertRun(() => assert.fail('unexpected journal effect'), { pinEngine: async () => {}, create: async (...args) => (calls.push(args[0]), 'id'), startContainer: async () => [] });
  const workload = present(plan.workloads[0]);
  const values = runtimeValues(plan, new Map([[workload.id, workload]]), new Map());
  for (const granted of [undefined, new Map(), new Map([['other', { source: f.tree, target: '/workspace' }]])]) {
    const containers = containerLauncher(live, engine, values, undefined, granted);
    await containers.prepare([workload]);
    await assert.rejects(containers.start(workload), { code: 'TRUST_MOUNT' });
  }
  // Nor does an engine that never declared the capability get one, even with the grant in hand.
  for (const silent of [new FakeEngine(), Object.assign(new FakeEngine(), { capabilities: undefined })]) {
    const containers = containerLauncher(live, silent, values, undefined, new Map([['web', { source: f.tree, target: '/workspace' }]]));
    await containers.prepare([workload]);
    await assert.rejects(containers.start(workload), { code: 'RUN_UNSUPPORTED' });
  }
  assert.ok(calls.every((kind) => kind === 'network'));
  // Podman serves the Docker API and still has no mount: its planner refuses the request field.
  assert.ok(!runtimeProviders.get('podman').capabilities.includes('mount'));
  const podman = runtimeProviders.get('podman').open({ socket: join(tmpdir(), 'sbx-no-such-socket') });
  assert.ok('plan' in podman);
  try {
    assert.equal(supports(podman, 'mount'), false);
    await assert.rejects(async () => podman.plan([request({ mount: { source: f.tree, target: '/workspace' } })]), { code: 'ENGINE_REQUEST' });
    assert.equal((await podman.plan([request()])).length, 1);
  } finally {
    podman.close();
  }
});

void test('granted, the run sends Docker exactly one read-only bind of the tree, and no other host path', async (t) => {
  const f = await fixture(t);
  await f.enroll();
  assert.deepEqual(await checkTrustMounts(f), [{ id: 'web', source: f.tree, target: '/workspace' }]);
  const { sent, journal } = await run(t, f);
  const creates = sent.filter(({ method, path }) => method === 'POST' && path.includes('/create'));
  assert.deepEqual(creates.map(({ path }) => path.split('/')[2]), ['networks', 'containers']);
  const body = present(creates[1]?.body);
  const host = objectField(body, 'HostConfig');
  assert.deepEqual(field(host, 'Mounts'), [{ Type: 'bind', Source: f.tree, Target: '/workspace', ReadOnly: true }]);
  assert.equal(field(body, 'WorkingDir'), '/workspace');
  assert.deepEqual(Object.keys(host).sort(), ['Mounts', 'NetworkMode', 'PortBindings']);
  assert.deepEqual(field(host, 'PortBindings'), { '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] });
  // The tree path is in the one bind and nowhere else in anything the daemon was sent.
  const text = JSON.stringify(sent);
  assert.equal(text.split(JSON.stringify(f.tree)).length - 1, 1);
  assert.ok(!text.includes(f.base + '/grants') && !text.includes('"Binds"') && !text.includes('Privileged'));
  // The journal holds the same intent, so a reviewer reads the bind that was sent.
  const intent = present(journal.resources.find(({ kind }) => kind === 'container')?.intent);
  assert.deepEqual([field(intent, 'mount'), field(intent, 'body', 'HostConfig', 'Mounts')], [{ source: f.tree, target: '/workspace' }, field(host, 'Mounts')]);
});

void test('a mounted directory that was replaced after approval is refused at the last moment', async (t) => {
  const f = await fixture(t, { web: { ...web, mount: { path: 'app', target: '/workspace' } } });
  await f.enroll();
  await assert.rejects(run(t, f, async () => {
    // After the grant was checked: the directory becomes a link to a place outside the tree.
    await rename(join(f.tree, 'app'), join(f.tree, 'moved'));
    await symlink(f.base, join(f.tree, 'app'));
  }), { code: 'TRUST_MOUNT' });
  await rm(join(f.tree, 'app'));
  await rename(join(f.tree, 'moved'), join(f.tree, 'app'));
  // Reached through a link from the start, it is never planned at all.
  await symlink(join(f.base, 'grants'), join(f.tree, 'linked'));
  await f.overlay({ web: { ...web, mount: { path: 'linked', target: '/workspace' } } });
  await assert.rejects(compilePlan({ tree: f.tree }), (error) => error instanceof DiscoveryError && typeof error.code === 'string' && ['PATH_OUTSIDE_TREE', 'UNSAFE_MOUNT'].includes(error.code));
  await assert.rejects(reviewTrust({ tree: f.tree }, f.authority), (error) => error instanceof DiscoveryError && typeof error.code === 'string' && ['PATH_OUTSIDE_TREE', 'UNSAFE_MOUNT'].includes(error.code));
});
