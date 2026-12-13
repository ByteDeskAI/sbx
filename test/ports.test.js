import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRunners, checkType } from '../src/checks/index.ts';
import { checkImageCapabilities, imageCapabilities, imageNeeds, imageSources, requireImageCapability } from '../src/images/index.ts';
import { compilePlan } from '../src/plan/compiler.ts';
import { createRegistry } from '../src/providers/registry.ts';
import { containerLauncher } from '../src/run/containers.js';
import { prepareRuntime } from '../src/run/preflight.js';
import { runtimeValues } from '../src/run/values.js';
import { secretSources } from '../src/secrets/index.js';
import { openRunStore, stores } from '../src/store/index.js';
import { reviewTrust } from '../src/trust/index.js';
import { imageEngine } from './conformance/images.ts';
import { entropy } from './conformance/secrets.ts';

const launcher = fileURLToPath(new URL('../bin/sbx.js', import.meta.url));

test('the image, secret, check and store ports each register today\'s code as their providers', () => {
  assert.deepEqual([imageSources, secretSources, checkRunners, stores].map(({ port, types }) => [port, types()]), [
    ['image source', ['preloaded']], ['secret source', ['generated']], ['check runner', ['command', 'http']],
    ['store', ['local-files']],
  ]);
  assert.deepEqual(imageCapabilities, ['pull', 'build']);
  assert.deepEqual(imageSources.get('preloaded').capabilities, []);
  assert.throws(() => imageSources.get('registry'),
    { code: 'PROVIDER_UNKNOWN', message: 'No image source provider is named "registry". Known: preloaded.' });
  assert.throws(() => checkRunners.get('browser'), { code: 'PROVIDER_UNKNOWN' });
  assert.throws(() => stores.register({ type: 'memory', openRuns() {} }), { code: 'PROVIDER_INVALID' });
  assert.deepEqual([checkType({ argv: [] }), checkType({ url: {} })], ['command', 'http']);
});

test('a build is an approved capability: it shows in trust review, and no built-in source provides it or a pull', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-ports-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const tree = join(base, 'tree');
  const grantStore = join(base, 'grants');
  await mkdir(join(tree, 'kiln'), { recursive: true });
  await mkdir(grantStore, { mode: 0o700 });
  await writeFile(join(tree, 'kiln', 'Dockerfile'), 'FROM scratch\n');
  await writeFile(join(tree, 'compose.yaml'), 'services:\n  kiln:\n    build: ./kiln\n  lamp:\n    image: busybox:1.37\n');
  const plan = await compilePlan({ tree });
  assert.deepEqual(imageNeeds(plan), [{ capability: 'build', workload: 'kiln' }]);

  // The review lists the build with its context and Dockerfile, as it did before the port existed.
  const review = await reviewTrust({ tree }, { launcher, grantStore });
  assert.deepEqual(review.capabilities.filter(({ kind }) => ['build', 'image'].includes(kind)), [
    { kind: 'build', id: 'kiln', scope: { context: 'kiln', dockerfile: 'kiln/Dockerfile' } },
    { kind: 'image', id: 'lamp', scope: { image: 'busybox:1.37' } },
  ]);

  // No source can build yet, so the plan's need is a capability gap. A run still refuses it as before.
  const preloaded = imageSources.get('preloaded');
  assert.throws(() => checkImageCapabilities(plan), {
    code: 'PROVIDER_CAPABILITY', message: 'The preloaded image source cannot provide "build", which "kiln" needs.',
    location: { file: 'compose.yaml', line: 2, column: 3 },
  });
  assert.throws(() => requireImageCapability(preloaded, 'pull', 'lamp'), {
    code: 'PROVIDER_CAPABILITY', message: 'The preloaded image source cannot provide "pull", which "lamp" needs.',
  });
  assert.throws(() => prepareRuntime(plan, [], { capabilities: () => ['containers', 'images', 'state'] }), {
    code: 'RUN_UNSUPPORTED', message: 'Container images must already be loaded in the accepted local engine.',
  });

  // A source that lists the capability passes the same gate.
  const registry = createRegistry('image source', ['resolve']);
  const builder = registry.register({ type: 'builder', capabilities: ['build'], resolve: preloaded.resolve });
  assert.doesNotThrow(() => checkImageCapabilities(plan, builder));
  assert.throws(() => requireImageCapability(builder, 'pull', 'lamp'), { code: 'PROVIDER_CAPABILITY' });
});

test('the launcher resolves images through the image source, once for each reference', async () => {
  const { engine, lookups, tripped } = imageEngine({ 'lamp:1': [] });
  const run = { pinEngine: async () => {} };
  const launcher = containerLauncher(run, engine, {});
  await launcher.prepare([{ id: 'a', image: 'lamp:1' }, { id: 'b', image: 'lamp:1' }]);
  assert.deepEqual(lookups, ['lamp:1']);
  await assert.rejects(launcher.prepare([{ id: 'c', image: 'absent:1' }]), { code: 'IMAGE_NOT_LOCAL', step: 'c' });
  assert.deepEqual(tripped, []);
  const asked = [];
  const source = { type: 'recording', capabilities: [], resolve: async (reference) => { asked.push(reference); return { id: 'x', volumes: [] }; } };
  await containerLauncher(run, engine, {}, source).prepare([{ id: 'a', image: 'lamp:1' }]);
  assert.deepEqual(asked, ['lamp:1']);
});

test('run values come from the secret source: new by default, and repeatable from fixed entropy', () => {
  const plan = { identities: ['lark', 'wren'], inputs: {} };
  const key = { kind: 'generated', type: 'string', id: 'key', bytes: 8, encoding: 'hex' };
  const make = (secrets) => {
    const values = runtimeValues(plan, new Map(), new Map(), new Map(), new Map(), secrets);
    return [values.identities, values.value(key), values.value(key), values.value({ ...key, id: 'other' })];
  };
  const [identities, first, again, other] = make();
  assert.deepEqual(Object.keys(identities), ['lark', 'wren']);
  assert.deepEqual([identities.lark.username, identities.lark.email], ['lark', 'lark@example.test']);
  assert.match(identities.lark.password, /^[A-Za-z0-9_-]{32}$/);
  assert.match(first, /^[a-f0-9]{16}$/);
  assert.equal(again, first);
  assert.notEqual(other, first);
  assert.notEqual(make()[1], first);
  const fixed = () => make(secretSources.get('generated').open({ random: entropy('fixed') }));
  assert.deepEqual(fixed(), fixed());
  // The bytes are used as they come: a login's 24 bytes as base64url, in the order the plan lists logins.
  const bytes = entropy('fixed');
  assert.equal(fixed()[0].lark.password, bytes(24).toString('base64url'));
  assert.equal(fixed()[0].wren.password, bytes(24).toString('base64url'));
  assert.equal(fixed()[1], bytes(8).toString('hex'));
});

test('the run and grant stores are opened through the store port', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-ports-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const direct = await import('../src/run/store.js');
  const viaPort = await openRunStore(base, { initialize: true });
  assert.equal((await direct.openRunStore(base)).id, viaPort.id);
  assert.equal(stores.get('local-files').openRuns, direct.openRunStore);
  assert.equal(stores.get('local-files').readGrant, (await import('../src/trust/store.js')).readGrant);
});
