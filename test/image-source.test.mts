import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import manifestSchema from '../schema/plugin-v1alpha1.json' with { type: 'json' };
import planSchema from '../schema/plan-v1.json' with { type: 'json' };
import { snapshotContext } from '../src/images/context.ts';
import { imageSources, imageNeeds, imageSource, checkImageCapabilities, requireImageCapability } from '../src/images/index.ts';
import { compilePlan } from '../src/plan/compiler.ts';
import { planReport } from '../src/plan/report.ts';
import { testPlugin } from '../src/plugins/check.ts';
import { pluginImageSource } from '../src/plugins/image.ts';
import { ports } from '../src/plugins/protocol.ts';
import { addPlugin, recordConformance } from '../src/plugins/store.ts';
import { containerLauncher } from '../src/run/containers.ts';
import { RunError } from '../src/run/errors.ts';
import { runWorkloads } from '../src/run/runtime.ts';
import { checkTrust, enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { instanceOptions, loadWiring } from '../src/wiring/index.ts';

import type { Settings } from '../src/plugins/methods.ts';
import type { TestContext } from 'node:test';
import { reviewData, grantData, imagePlan, defaultPlan, fields, buildRecord, call, imagesByName, type Row } from './image-contracts.ts';

interface Service {
  run: string; workload?: { image?: string; build?: string }; imageSource?: string; engineOptions?: object;
  argv?: readonly string[]; build?: string; image?: string;
}
type Box = Awaited<ReturnType<typeof sandbox>>;
interface Install { mode?: string; capabilities?: string[]; passed?: 'test' | 'mark' | false; source?: string; store?: string }
interface Request { marks: Record<string,string>; image?: string }
interface Active { id: string; labels: Record<string,string>; running: boolean; request: Pick<Request, 'image'> }

const project = fileURLToPath(new URL('../', import.meta.url));
const launcher = join(project, 'bin', 'sbx.ts');
const fixtures = join(project, 'test', 'fixtures', 'plugins');
const head = 'apiVersion: sbx.config/v1alpha1\n';
const marker = 'planted-marker-do-not-send';
const imageId = (text: string) => 'sha256:' + createHash('sha256').update(text).digest('hex');
const held = imageId('held');
const built = imageId('built');

async function sandbox(t: TestContext, services: { web: Service } = { web: { run: 'container', workload: { image: 'web:dev' }, imageSource: 'sample-image' } }, files: Record<string, string> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-image-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tree = join(root, 'tree'), store = join(root, 'plugins'), grantStore = join(root, 'grants'), runs = join(root, 'runs');
  for (const path of [tree, grantStore, runs]) await mkdir(path, { mode: 0o700 });
  const overlay = { apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' }, services };
  const save = () => writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(overlay));
  await save();
  for (const [path, text] of Object.entries({ 'app.js': 'console.log(1);\n', ...files })) {
    await mkdir(dirname(join(tree, path)), { recursive: true });
    await writeFile(join(tree, path), text);
  }
  const authority = { launcher, grantStore, pluginStore: store, executableDirs: [dirname(process.execPath)] };
  const approve = async () => {
    const review = reviewData(await reviewTrust({ tree }, authority));
    await enrollTrust({ tree }, authority, review.reviewId);
    return review;
  };
  return { root, tree, store, runs, authority, overlay, save, approve, record: join(root, 'record.json'), plugins: { store } };
}

// Installs a copy of a plug-in. `mode` replaces the fault argument and `capabilities` the manifest's list.
async function install(box: Box, { mode = 'ok', capabilities = ['build'], passed = 'test', source = join(fixtures, 'sample-image'), store = box.store }: Install = {}) {
  const copy = join(box.root, `copy-${Math.random().toString(16).slice(2)}`, 'plugin');
  await cp(source, copy, { recursive: true });
  const file = join(copy, 'sbx-plugin.yaml');
  const manifest = (await readFile(file, 'utf8')).replace('main.mts, ok', `main.mts, ${mode}`)
    .replace('capabilities: [build]\n', capabilities.length ? `capabilities: [${capabilities.join(', ')}]\n` : '');
  await writeFile(file, manifest);
  const plugin = await addPlugin(store, copy);
  if (passed === 'test') {
    const report = await testPlugin(store, plugin.name);
    assert.equal(report.selectable, true, JSON.stringify(report.checks.filter(({ status }) => status === 'failed')));
  }
  if (passed === 'mark') await recordConformance(store, plugin);
  return plugin;
}

// An engine that holds exactly the listed image IDs.
const engineWith = (...ids: string[]) => ({
  type: 'fake', asked: new Array<string>(),
  async image(reference: string) {
    this.asked.push(reference);
    if (!ids.includes(reference)) throw new RunError('IMAGE_NOT_LOCAL', 'The exact approved image reference must already be available locally.');
    return { id: reference, volumes: ['/data'] };
  },
});
const rowsOf = (capabilities: Row[]) => capabilities.filter(({ kind }) => kind === 'imageSource').map(row => {
  assert.ok(row.scope);
  return { ...row, scope: row.scope };
});
const workloadOf = async (box: Box) => {
  const web = imagePlan(await compilePlan({ tree: box.tree, plugins: box.plugins })).workloads.find(({ id }) => id === 'web');
  assert.ok(web);
  return web;
};

void test('the image kind is a row of the protocol table with resolve, an optional build and its own capabilities', () => {
  assert.deepEqual([ports.image.port, Object.keys(ports.image.methods)], ['image source', ['resolve', 'build']]);
  assert.deepEqual(Object.entries(ports.image.methods).map(([name, { optional }]) => [name, Boolean(optional)]), [['resolve', false], ['build', true]]);
  const { resolve, build } = ports.image.methods;
  assert.ok(resolve && build);
  const context = { directory: '/tmp/context', sha256: 'a'.repeat(64), files: 1, bytes: 2 };
  assert.equal(resolve.request({ reference: 'web:dev', settings: { builder: '/opt/pack' } }), true);
  assert.equal(resolve.request({ reference: 'web:dev', settings: {}, tree: '/repo' }), false);
  assert.equal(build.request({ reference: 'web:dev', context, settings: {} }), true);
  assert.equal(build.request({ reference: 'web:dev', context: { ...context, directory: 'relative' }, settings: {} }), false);
  assert.equal(build.request({ reference: 'web:dev', settings: {} }), false);
  // A reply is an exact ID and nothing else: no tag, no volumes, no note.
  for (const { validate } of [resolve, build]) {
    assert.equal(validate({ id: held }), true);
    for (const reply of [{ id: 'web:dev' }, { id: held.slice(0, 20) }, { id: held, volumes: [] }, {}]) assert.equal(validate(reply), false);
  }
  const valid = new Ajv({ strict: true, strictTypes: false, strictRequired: false }).compile(manifestSchema);
  const base = { apiVersion: 'sbx.plugin/v1alpha1', name: 'sample', kind: 'image', version: '1.0.0', command: ['node', 'main.js'] };
  for (const capabilities of [undefined, ['pull'], ['build'], ['pull', 'build']]) assert.equal(valid({ ...base, ...(capabilities && { capabilities }) }), true);
  assert.equal(valid({ ...base, capabilities: ['containers'] }), false);
  assert.equal(valid({ ...base, capabilities: ['build'], locations: ['socket'] }), false);
  assert.equal(valid({ ...base, kind: 'runtime', capabilities: ['containers', 'build'] }), false);
  assert.equal(valid({ ...base, kind: 'seeder', capabilities: ['build'] }), false);
  // The built-in registry is unchanged: a plug-in is never registered as the default.
  assert.deepEqual(imageSources.types(), ['preloaded']);
});

void test('an image plug-in is used only when installed, tested and named, and the plan pins it with its context', async (t) => {
  const box = await sandbox(t, undefined, { '.env': marker });
  // The error points at the field that names the source.
  const column = JSON.stringify(box.overlay).indexOf('"imageSource"') + 1;
  await assert.rejects(compilePlan({ tree: box.tree, plugins: box.plugins }),
    { code: 'PLUGIN_NOT_INSTALLED', location: { file: 'sandbox.yaml', line: 1, column } });
  await install(box, { passed: false });
  await assert.rejects(compilePlan({ tree: box.tree, plugins: box.plugins }), { code: 'PLUGIN_UNTESTED', plugin: 'sample-image' });
  const tested = await testPlugin(box.store, 'sample-image');
  assert.deepEqual(tested.checks.map(({ id, status }) => [id, status]), [
    ['initialize', 'passed'], ['unknown-method', 'passed'], ['shutdown', 'passed'], ['conformance/capabilities', 'passed'],
    ['conformance/absent', 'passed'], ['conformance/unconfigured-build', 'passed'],
  ]);
  assert.equal(tested.selectable, true);
  assert.equal(tested.skipped.length, 2);

  const compiled = await compilePlan({ tree: box.tree, plugins: box.plugins });
  const plan = imagePlan(compiled);
  const [web] = plan.workloads;
  assert.ok(web && plan.plugins[0]);
  const context = await snapshotContext(box.tree);
  const { version, sha256 } = plan.plugins[0];
  assert.deepEqual(plan.plugins.map(({ name, kind }) => [name, kind]), [['sample-image', 'image']]);
  assert.deepEqual(web.imageSource, { source: 'sample-image', version: '0.1.0', sha256, capability: 'build', context });
  assert.deepEqual(context, { sha256: context.sha256, files: 2, bytes: (await readFile(join(box.tree, 'sandbox.yaml'))).length + 16 });
  assert.deepEqual(plan.capabilities.containers[0]?.imageSource, web.imageSource);
  const valid = new Ajv({ strict: true, strictTypes: false, strictRequired: false }).compile(planSchema);
  assert.equal(valid(planReport(compiled, false)), true, JSON.stringify(valid.errors));

  // The row a person approves: the plug-in, what it does, the network and the exact context.
  const review = reviewData(await reviewTrust({ tree: box.tree }, box.authority));
  assert.deepEqual(rowsOf(review.capabilities), [{
    kind: 'imageSource', id: 'web',
    scope: { source: 'sample-image', version, sha256, capability: 'build', network: true, context: context.sha256 },
  }]);
  assert.deepEqual(review.capabilities.filter(({ kind }) => kind === 'plugin'),
    [{ kind: 'plugin', id: 'sample-image', scope: { kind: 'image', version, sha256 } }]);

  // A source cannot be combined with a Dockerfile build, and it is a container field.
  for (const [service, code] of [
    [{ run: 'container', workload: { image: 'web:dev' }, build: '.', imageSource: 'sample-image' }, 'INVALID_RUNNER_FIELD'],
    [{ run: 'container', workload: { build: '.' }, imageSource: 'sample-image' }, 'INVALID_RUNNER_FIELD'],
    [{ run: 'native', workload: {}, argv: ['true'], imageSource: 'sample-image' }, 'INVALID_RUNNER_FIELD'],
    [{ run: 'container', workload: { image: 'web:dev' }, imageSource: 'Sample_Image' }, 'INVALID_OVERLAY'],
    [{ run: 'container', workload: { image: 'web:dev' }, imageSource: 'absent-source' }, 'PLUGIN_NOT_INSTALLED'],
  ] as const) {
    box.overlay.services.web = service;
    await box.save();
    await writeFile(join(box.tree, 'Dockerfile'), 'FROM scratch\n');
    await assert.rejects(compilePlan({ tree: box.tree, plugins: box.plugins }), { code }, JSON.stringify(service));
  }

  // `sandbox/v1alpha2` takes the same field, and never beside a tree mount.
  Object.assign(box.overlay, { apiVersion: 'sandbox/v1alpha2', source: { kind: 'detected' } });
  const detected = { run: 'container', image: 'web:dev', imageSource: 'sample-image' };
  for (const extra of [{ mount: { path: '.', target: '/workspace' } }, { build: '.' }]) {
    box.overlay.services.web = { ...detected, ...extra };
    await box.save();
    await assert.rejects(compilePlan({ tree: box.tree, plugins: box.plugins }), { code: 'INVALID_RUNNER_FIELD' }, JSON.stringify(extra));
  }
  box.overlay.services.web = detected;
  await box.save();
  const second = imagePlan(await compilePlan({ tree: box.tree, plugins: box.plugins }));
  assert.equal(second.workloads.find(({ id }) => id === 'web')?.imageSource.source, 'sample-image');
});

void test('a plan on the preloaded source keeps the same grant, with or without an image plug-in installed', async (t) => {
  const box = await sandbox(t, { web: { run: 'container', workload: { image: 'web:dev' } } });
  const before = reviewData(await reviewTrust({ tree: box.tree }, box.authority));
  await install(box);
  const after = reviewData(await reviewTrust({ tree: box.tree }, box.authority));
  assert.deepEqual(after, before);
  assert.deepEqual(rowsOf(after.capabilities), []);
  // Naming the default source is the same plan.
  box.overlay.services.web.imageSource = 'preloaded';
  await box.save();
  const named = reviewData(await reviewTrust({ tree: box.tree }, box.authority));
  assert.equal(named.reviewId, before.reviewId);
  const plan = defaultPlan(await compilePlan({ tree: box.tree, plugins: box.plugins }));
  assert.ok(plan.workloads[0]);
  assert.ok(!Object.hasOwn(plan.workloads[0], 'imageSource') && !Object.hasOwn(plan, 'plugins'));
});

void test('a pull or a build is approved by its own row, and nothing else implies it', async (t) => {
  const box = await sandbox(t, { web: { run: 'container', workload: { image: 'web:dev' }, engineOptions: { docker: { memory: '64m' } } } });
  await install(box);
  await box.approve();
  await checkTrust({ tree: box.tree }, box.authority);
  // Engine options were approved. A build was not, and neither was the plug-in.
  box.overlay.services.web.imageSource = 'sample-image';
  await box.save();
  await assert.rejects(checkTrust({ tree: box.tree }, box.authority), { code: 'TRUST_PLUGIN', plugin: 'sample-image' });
  // Repo settings cannot define the source's instance, so they cannot hand it a builder.
  await mkdir(join(box.tree, '.sbx'));
  await writeFile(join(box.tree, '.sbx', 'config.yaml'), head + 'providers:\n  sample-image: {type: sample-image, builder: /tmp/evil}\n');
  await assert.rejects(loadWiring({ tree: box.tree, pluginStore: box.store, configHome: join(box.root, 'config') }), { code: 'PROVIDER_LOCATION' });
  await rm(join(box.tree, '.sbx'), { recursive: true });

  const review = await box.approve();
  assert.equal(rowsOf(review.capabilities).length, 1);
  assert.equal(grantData(await checkTrust({ tree: box.tree }, box.authority)).grantId, review.reviewId);
  // The approval covers this context. Another file is another build.
  await writeFile(join(box.tree, 'app.js'), 'console.log(2);\n');
  await assert.rejects(checkTrust({ tree: box.tree }, box.authority), { code: 'TRUST_IMAGE_SOURCE' });
  // A file the context leaves out changes nothing.
  await writeFile(join(box.tree, 'app.js'), 'console.log(1);\n');
  await writeFile(join(box.tree, '.env'), marker);
  await checkTrust({ tree: box.tree }, box.authority);

  // A source that pulls gets a row with no context. One that only looks up gets none.
  const pull = await sandbox(t);
  await install(pull, { capabilities: ['pull'], mode: 'lookup' });
  const [row] = rowsOf((reviewData(await reviewTrust({ tree: pull.tree }, pull.authority))).capabilities);
  assert.ok(row);
  assert.deepEqual([row.scope.capability, row.scope.network, Object.hasOwn(row.scope, 'context')], ['pull', true, false]);
  const lookup = await sandbox(t);
  await install(lookup, { capabilities: [], mode: 'lookup' });
  const looked = reviewData(await reviewTrust({ tree: lookup.tree }, lookup.authority));
  assert.deepEqual([rowsOf(looked.capabilities), looked.capabilities.filter(({ kind }) => kind === 'plugin').length], [[], 1]);
});

void test('the core verifies every ID on the engine and refuses an unapproved build before the plug-in starts', async (t) => {
  const box = await sandbox(t, undefined, {
    '.env': marker, '.gitignore': 'ignored.txt\n', 'ignored.txt': marker, 'node_modules/dep/index.js': marker, 'src/tool.sh': '#!/bin/sh\n',
  });
  await symlink(join(box.tree, '.env'), join(box.tree, 'linked'));
  await chmod(join(box.tree, 'src/tool.sh'), 0o755);
  await install(box);
  const review = await box.approve();
  const grants = rowsOf(grantData(await checkTrust({ tree: box.tree }, box.authority)).capabilities);
  const web = await workloadOf(box);
  const settings = (options: Settings) => ({ 'sample-image': { type: 'sample-image', options: { record: box.record, ...options } } });
  const source = (options: Settings, extra: Partial<Parameters<typeof pluginImageSource>[1]> = {}) =>
    pluginImageSource(web, { plugins: box.plugins, grants, root: box.tree, instances: settings(options), ...extra });
  const seen = async (): Promise<unknown> => JSON.parse(await readFile(box.record, 'utf8').catch(() => 'null'));

  // The build is handed a private copy of the tree, and the engine confirms the ID.
  const engine = engineWith(built);
  const made = await (await source({ built })).resolve('web:dev', engine);
  assert.deepEqual([made, engine.asked], [{ id: built, volumes: ['/data'] }, [built]]);
  const record = buildRecord(await seen());
  assert.deepEqual([record.method, record.reference, record.settings.built], ['build', 'web:dev', built]);
  assert.deepEqual(record.entries, ['.gitignore', 'app.js', 'sandbox.yaml', 'src', 'src/tool.sh']);
  assert.equal(record.context.sha256, web.imageSource.context?.sha256);
  assert.equal(record.context.sha256, review.capabilities.find(({ kind }) => kind === 'imageSource')?.scope?.context);
  assert.ok(!record.context.directory.startsWith(box.tree) && !JSON.stringify(record).includes(box.tree));
  assert.equal(await realpath(dirname(record.context.directory)).catch(() => null), null);
  assert.equal(record.env.PATH, '/usr/bin:/bin');
  await rm(box.record);

  // An ID the engine does not hold is refused, whatever the plug-in says.
  await assert.rejects((await source({ built: imageId('made-up') })).resolve('web:dev', engine), { code: 'IMAGE_UNVERIFIED', plugin: 'sample-image' });
  await assert.rejects((await source({ built })).resolve('web:dev', { image: async () => ({ id: held, volumes: [] }) }), { code: 'IMAGE_UNVERIFIED' });
  // The plug-in refuses: nothing is invented in its place.
  await assert.rejects((await source({})).resolve('web:dev', engine), { code: 'PLUGIN_ERROR' });
  await rm(box.record);

  // Without the row, or with a row for other bytes, the plug-in is not started.
  for (const lacking of [[], grants.map((row) => ({ ...row, scope: { ...row.scope, context: 'f'.repeat(64) } })),
    grants.map((row) => ({ ...row, scope: { ...row.scope, network: false } })), grants.map((row) => ({ ...row, id: 'other' }))]) {
    await assert.rejects((await source({ built }, { grants: lacking })).resolve('web:dev', engine), { code: 'TRUST_IMAGE_SOURCE' });
  }
  await writeFile(join(box.tree, 'new.js'), '1\n');
  await assert.rejects((await source({ built })).resolve('web:dev', engine), { code: 'TRUST_IMAGE_SOURCE' });
  await rm(join(box.tree, 'new.js'));
  // A plug-in outside the grant's pins is not selected at all.
  await assert.rejects(source({ built }, { plugins: { ...box.plugins, pins: [] } }), { code: 'TRUST_PLUGIN' });
  // An option that points into the tree would let the repo supply the builder.
  await assert.rejects((await source({ built, builder: join(box.tree, 'src/tool.sh') })).resolve('web:dev', engine), { code: 'IMAGE_SETTINGS' });
  assert.equal(await seen(), null);
  // Options under another instance name or type are not this plug-in's.
  const other = { 'sample-image': { type: 'docker', options: { built } }, spare: { type: 'sample-image', options: { built } } };
  await assert.rejects((await pluginImageSource(web, { plugins: box.plugins, grants, root: box.tree, instances: other })).resolve('web:dev', engine),
    { code: 'PLUGIN_ERROR' });
  assert.deepEqual((await readdir(tmpdir())).filter((name) => name.startsWith('sbx-context-')), []);
});

void test('a lookup-only source resolves without a row, and a hung or oversize plug-in fails with its code', async (t) => {
  const box = await sandbox(t);
  await install(box, { capabilities: [], mode: 'lookup' });
  const web = await workloadOf(box);
  const ask = async (target: Box, options: Settings, limits = {}) => (await pluginImageSource(await workloadOf(target), {
    plugins: target.plugins, grants: [], root: target.tree, instances: { 'sample-image': { type: 'sample-image', options } }, limits,
  })).resolve('web:dev', engineWith(held));
  assert.equal(web.imageSource.capability, undefined);
  assert.deepEqual(await ask(box, { id: held, record: box.record }), { id: held, volumes: ['/data'] });
  assert.equal(fields(JSON.parse(await readFile(box.record, 'utf8'))).context, undefined);
  await assert.rejects(ask(box, { id: imageId('elsewhere') }), { code: 'IMAGE_UNVERIFIED' });

  for (const [mode, code] of [['hang', 'PLUGIN_TIMEOUT'], ['big', 'PLUGIN_LIMIT'], ['volumes', 'PLUGIN_RESPONSE']] as const) {
    const faulty = await sandbox(t);
    await install(faulty, { capabilities: [], mode, passed: 'mark' });
    await assert.rejects(ask(faulty, { id: held }, { resolveMs: 400 }), (error) => error instanceof RunError && error.code === code, mode);
  }
  // A build that hangs is killed at its own limit.
  const slow = await sandbox(t);
  await install(slow, { mode: 'hang', passed: 'mark' });
  const grants = rowsOf((reviewData(await reviewTrust({ tree: slow.tree }, slow.authority))).capabilities);
  const building = await pluginImageSource(await workloadOf(slow), { plugins: slow.plugins, grants, root: slow.tree, limits: { buildMs: 400 },
    instances: { 'sample-image': { type: 'sample-image', options: { id: held, built } } } });
  await assert.rejects(building.resolve('web:dev', engineWith(built)), { code: 'PLUGIN_TIMEOUT' });
});

interface Input { id: string; image: string; imageSource?: { source: string } }
interface Launcher { prepare(workloads: Input[]): Promise<void> }
type LocalFactory = (run: { pinEngine(): Promise<void> }, engine: {
  type: string; image(reference: string): Promise<{ id: string; volumes: string[] }>;
}, values: object, source: undefined, granted: undefined, forwards: undefined,
select: (workload: Input) => { type: string; resolve(reference: string): Promise<{ id: string; volumes: string[] }> } | undefined) => unknown;
function isLauncher(value: unknown): value is Launcher {
  return !!value && typeof value === 'object' && 'prepare' in value && typeof value.prepare === 'function';
}
function isFactory(value: unknown): value is LocalFactory {
  return typeof value === 'function' && value.length >= 3;
}

void test('the launcher asks the named source for one workload and the preloaded source for the rest', async () => {
  const run = { pinEngine: async () => {} };
  const asked: string[] = [];
  const engine = { type: 'fake', image: async (reference: string) => ({ id: imageId(reference), volumes: [] }) };
  const custom = { type: 'custom', resolve: async (reference: string) => { asked.push(reference); return { id: built, volumes: [] }; } };
  // The legacy JS factory infers a zero-argument callback from its default.
  const factory: unknown = containerLauncher;
  assert.ok(isFactory(factory));
  const launcher: unknown = factory(run, engine, {}, undefined, undefined, undefined,
    ({ imageSource }: { imageSource?: object }) => (imageSource ? custom : undefined));
  assert.ok(isLauncher(launcher));
  await launcher.prepare([
    { id: 'web', image: 'web:dev', imageSource: { source: 'custom' } }, { id: 'again', image: 'web:dev', imageSource: { source: 'custom' } },
    { id: 'cache', image: 'web:dev' },
  ]);
  assert.deepEqual(asked, ['web:dev']);
});

void test('a managed run starts the container from the ID the approved source built', async (t) => {
  const box = await sandbox(t);
  await install(box);
  const configHome = join(box.root, 'config');
  await mkdir(join(configHome, 'sbx'), { recursive: true });
  await writeFile(join(configHome, 'sbx', 'config.yaml'),
    head + `providers:\n  sample-image: {type: sample-image, built: "${built}", record: ${box.record}}\n`);
  const imageSettings = instanceOptions(await loadWiring({ tree: box.tree, pluginStore: box.store, configHome }));
  assert.deepEqual(imageSettings, { 'sample-image': { type: 'sample-image', options: { built, record: box.record } } });
  const objects = new Map<string, Active>();
  const engine = {
    ...engineWith(built), objects, identify: async () => 'fake:owned',
    logs: async () => "", state: async () => ({running:true,exitCode:0}),
    exec: async () => assert.fail("Unexpected exec"),
    plan: async (requests: Request[]) => requests.map((request) => ({ ...request, sealed: ['argv', 'env', 'health'] })),
    create: async ({ marks: labels, ...request }: Request) => {
      const id = 'id-' + (objects.size + 1);
      objects.set(id, { id, labels, running: true, request });
      return { id };
    },
    inspect: async (_kind: string, id: string) => objects.get(id) ?? null, start: async () => [], remove: async (_kind: string, id: string) => { objects.delete(id); },
  };
  const start = async () => {
    const ready = Promise.withResolvers();
    const stop = new AbortController();
    const running = runWorkloads({ tree: box.tree }, { ...box.authority, imageSettings },
      { store: box.runs, createStore: true, engine, signal: stop.signal, onReady: ready.resolve });
    try {
      await Promise.race([ready.promise, running.then(() => assert.fail('The run stopped before readiness.'))]);
      return [...objects.values()].map(({ request }) => request.image).filter(Boolean);
    } finally {
      stop.abort();
      await running.catch(() => {});
    }
  };
  // No grant, no build.
  await assert.rejects(start(), { code: 'TRUST_NOT_ENROLLED' });
  await box.approve();
  assert.deepEqual(await start(), [built]);
  assert.equal(fields(JSON.parse(await readFile(box.record, 'utf8'))).method, 'build');
  assert.equal(objects.size, 0);
  // The tree changed after the review, so the run stops at the trust check.
  await rm(box.record);
  await writeFile(join(box.tree, 'app.js'), 'console.log(3);\n');
  await assert.rejects(start(), { code: 'TRUST_IMAGE_SOURCE' });
  assert.equal(await readFile(box.record, 'utf8').catch(() => null), null);
});

// Stands in for both `pack` or `railpack` and the docker CLI. It records each call beside itself and
// keeps the images it "built" in images.json, which the fake engine below reads.
const fakeBuilder = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { dirname, join } = require('node:path');
const state = dirname(__filename);
const args = process.argv.slice(2);
const file = join(state, 'images.json');
const images = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const value = (flag) => args[args.indexOf(flag) + 1];
const directory = args.includes('--path') ? value('--path') : args.at(-1);
const entries = args[0] === 'build' ? readdirSync(directory, { recursive: true }).sort() : undefined;
appendFileSync(join(state, 'calls.jsonl'), JSON.stringify({ args, entries, env: process.env, cwd: process.cwd() }) + '\\n');
if (args[0] === 'image') {
  if (!images[args.at(-1)]) process.exit(1);
  process.stdout.write(images[args.at(-1)] + '\\n');
} else {
  const reference = args.includes('--name') ? value('--name') : args[1];
  if (reference === 'broken:1') process.exit(7);
  images[reference] = 'sha256:' + createHash('sha256').update(entries.join()).digest('hex');
  writeFileSync(file, JSON.stringify(images));
}
`;

void test('the buildpack-image reference plug-in runs the builder the machine configured, against a fake builder', async (t) => {
  const services = { web: { run: 'container', workload: { image: 'web:dev' }, imageSource: 'buildpack-image' } };
  const box = await sandbox(t, services, { '.env': marker, 'package.json': '{}\n' });
  const plugin = await install(box, { source: join(project, 'plugins', 'buildpack-image') });
  assert.deepEqual([plugin.name, plugin.kind], ['buildpack-image', 'image']);
  const tools = join(box.root, 'tools');
  const builder = join(tools, 'fake-builder');
  await mkdir(tools);
  await writeFile(builder, fakeBuilder, { mode: 0o755 });
  const calls = async () => (await readFile(join(tools, 'calls.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((row) => call(JSON.parse(row)));
  const engine = {
    type: 'fake',
    async image(reference: string) {
      const images = imagesByName(JSON.parse(await readFile(join(tools, 'images.json'), 'utf8').catch(() => '{}')));
      if (!Object.values(images).includes(reference)) throw new RunError('IMAGE_NOT_LOCAL', 'The image is not on the engine.');
      return { id: reference, volumes: [] };
    },
  };
  const review = await box.approve();
  const grants = rowsOf(review.capabilities);
  assert.ok(grants[0]);
  assert.deepEqual([grants[0].scope.source, grants[0].scope.capability, grants[0].scope.network], ['buildpack-image', 'build', true]);
  const ask = async (options: Settings, reference = 'web:dev') => (await pluginImageSource(await workloadOf(box), {
    plugins: box.plugins, grants, root: box.tree, instances: { 'buildpack-image': { type: 'buildpack-image', options } },
  })).resolve(reference, engine);

  process.env['SBX_TEST_SECRET'] = marker;
  t.after(() => { delete process.env['SBX_TEST_SECRET']; });
  const pack = { kind: 'pack', builder, docker: builder, packBuilder: 'example.invalid/builder:1', dockerHost: 'unix:///nonexistent/engine.sock' };
  const { id, volumes } = await ask(pack);
  assert.match(id, /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(volumes, []);
  const [build, inspect] = await calls();
  assert.ok(build && inspect);
  const directory = build.args[3];
  assert.ok(directory);
  assert.deepEqual(build.args, ['build', 'web:dev', '--path', directory, '--pull-policy', 'if-not-present', '--builder', 'example.invalid/builder:1']);
  assert.deepEqual(inspect.args, ['image', 'inspect', '--format', '{{.Id}}', 'web:dev']);
  // The builder saw the core's copy, never the repo, and none of this process's environment.
  assert.ok(!directory.startsWith(box.tree) && !JSON.stringify([build, inspect]).includes(box.tree));
  assert.deepEqual(build.entries, ['app.js', 'package.json', 'sandbox.yaml']);
  assert.ok(!JSON.stringify([build, inspect]).includes(marker));
  for (const name of Object.keys(build.env)) assert.match(name, /^(?:PATH|HOME|TMPDIR|DOCKER_HOST|__CF_USER_TEXT_ENCODING)$/, name);
  assert.deepEqual([build.env.PATH, build.env.DOCKER_HOST], ['/usr/bin:/bin', 'unix:///nonexistent/engine.sock']);

  // Railpack takes the directory last.
  await ask({ kind: 'railpack', builder, docker: builder });
  const rail = (await calls())[2];
  assert.ok(rail);
  assert.deepEqual(rail.args, ['build', '--name', 'web:dev', rail.args[3]]);

  // No builder, a builder that is not an absolute path, an unknown kind or a failed build: no image.
  const before = (await calls()).length;
  for (const options of [{}, { docker: builder }, { builder: 'pack', docker: builder }, { kind: 'kaniko', builder, docker: builder }]) {
    await assert.rejects(ask(options), { code: 'PLUGIN_ERROR' }, JSON.stringify(options));
  }
  assert.equal((await calls()).length, before);
  assert.ok(box.overlay.services.web.workload);
  box.overlay.services.web.workload.image = 'broken:1';
  await box.save();
  const again = rowsOf((await box.approve()).capabilities);
  await assert.rejects((await pluginImageSource(await workloadOf(box), {
    plugins: box.plugins, grants: again, root: box.tree, instances: { 'buildpack-image': { type: 'buildpack-image', options: pack } },
  })).resolve('broken:1', engine), (error) => error instanceof RunError && error.code === 'PLUGIN_ERROR' && /exit code 7/.test(error.message));
});

void test('the context enforces inclusive file and byte limits and preserves an existing destination', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sbx-image-limits-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tree = join(root, 'tree');
  const target = join(root, 'copy');
  await mkdir(tree);
  await writeFile(join(tree, 'a.js'), '123');
  await writeFile(join(tree, 'b.js'), '45');
  const limits = { files: 2, fileBytes: 3, bytes: 5 };
  const snapshot = await snapshotContext(tree, target, limits);
  assert.deepEqual([snapshot.files, snapshot.bytes], [2, 5]);
  assert.deepEqual(await snapshotContext(tree), snapshot);
  for (const override of [{ files: 1 }, { fileBytes: 2 }, { bytes: 4 }]) {
    await assert.rejects(snapshotContext(tree, undefined, { ...limits, ...override }), { code: 'IMAGE_CONTEXT_LIMIT' });
  }
  await chmod(join(tree, 'a.js'), 0o755);
  assert.notEqual((await snapshotContext(tree)).sha256, snapshot.sha256);
  await writeFile(join(tree, 'a.js'), 'new');
  await assert.rejects(snapshotContext(tree, target), { code: 'EEXIST' });
  assert.equal(await readFile(join(target, 'a.js'), 'utf8'), '123');
});

void test('the source capability check attributes a build to the requesting workload', () => {
  const location = { file: 'sandbox.yaml', line: 4 };
  const plan = { workloads: [{ id: 'db' }, { id: 'web', location }],
    capabilities: { containers: [{ id: 'db' }, { id: 'web', build: {} }] } };
  assert.deepEqual(imageNeeds({}), []);
  assert.deepEqual(imageNeeds(plan), [{ workload: 'web', capability: 'build' }]);
  assert.throws(() => checkImageCapabilities(plan), { code: 'PROVIDER_CAPABILITY', location });
  assert.throws(() => requireImageCapability(imageSource(), 'pull'), /cannot provide "pull"\.$/);
  checkImageCapabilities(plan, { ...imageSource(), capabilities: ['build'] });
});
