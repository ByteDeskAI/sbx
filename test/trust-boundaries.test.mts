import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, writeFile, rm, symlink, rename, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import type { Tree } from '../src/tree.ts';
import { compilePlan } from '../src/plan/compiler.ts';
import type { Capability } from '../src/trust/contracts.ts';
import {
  approvedMounts,
  approvedPlugins,
  approvedImageSources,
  requireCapabilities,
  resolveCapabilities,
  summarizeCapabilities,
} from '../src/trust/capabilities.ts';
import {
  digest,
  ownedDirectory,
  verifyLocation,
  identifyCheckout,
  resolveExecutable,
  resolveExecutableDirectory,
  sameIdentity,
} from '../src/trust/identity.ts';

async function workspace(t: TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-trust-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

void test('directory identities pin canonical roots and registered linked checkouts', async (t) => {
  const base = await workspace(t);
  const root = join(base, 'child'),
    commonDir = join(base, 'repo', '.git'),
    gitDir = join(commonDir, 'worktrees', 'child');
  await mkdir(root);
  await mkdir(gitDir, { recursive: true });
  const linked: Tree = { kind: 'git', root, git: { linked: true, commonDir, gitDir, revision: null } };
  const denied = { code: 'TRUST_CHECKOUT' };
  for (const path of ['relative', join(base, 'missing')]) {
    await assert.rejects(ownedDirectory(path, denied.code), denied);
    await assert.rejects(resolveExecutableDirectory(path), { code: 'TRUST_EXECUTABLE' });
  }
  const alias = join(base, 'other');
  await symlink(root, alias);
  assert.equal(await resolveExecutableDirectory(alias), root);
  await assert.rejects(identifyCheckout({ ...linked, root: alias }), denied);
  await assert.rejects(identifyCheckout({ ...linked, git: { ...linked.git, commonDir: alias } }), denied);
  await assert.rejects(identifyCheckout({ ...linked, git: { ...linked.git, gitDir: alias } }), denied);
  await mkdir(join(root, '.git'));
  await assert.rejects(identifyCheckout(linked), denied);
  await rename(join(root, '.git'), join(root, 'old'));
  for (const path of [join(root, '.git'), join(gitDir, 'gitdir'), join(gitDir, 'commondir')])
    await writeFile(path, 'registration');
  const checkout = await identifyCheckout(linked);
  assert.equal(checkout.root.path, dirname(commonDir));
  const region = await ownedDirectory(base, denied.code);
  await verifyLocation(linked, [checkout.root, region]);
  await assert.rejects(verifyLocation(linked, [checkout.root, { ...region, inode: 'stale' }]), {
    code: 'TRUST_WORKTREE_LOCATION',
    location: { file: '.git', line: 1, column: 1 },
  });
});

void test('executable search respects ordering, canonical paths and changed bytes', async (t) => {
  const base = await workspace(t);
  const first = join(base, 'first'),
    second = join(base, 'second');
  await mkdir(first);
  await mkdir(second);
  const command = join(second, 'sample');
  await writeFile(command, 'one', { mode: 0o700 });
  const denied = { code: 'TRUST_EXECUTABLE' };
  const original = await resolveExecutable('sample', [first, second], []);
  assert.equal(original.path, command);
  assert.deepEqual(await resolveExecutable(command, [first, second], []), original);
  await writeFile(command, 'two');
  assert.ok(!sameIdentity(original, await resolveExecutable(command, [second], [])));
  for (const arg of ['.', '..', './sample', command, 'missing'])
    await assert.rejects(resolveExecutable(arg, [first], []), denied);
  await assert.rejects(resolveExecutable(command, [second], [base]), denied);
  await assert.rejects(resolveExecutableDirectory(command), denied);
  await assert.rejects(ownedDirectory(command, denied.code), denied);
  await symlink(command, join(first, 'sample'));
  await assert.rejects(resolveExecutable('sample', [first], []), denied);
  await chmod(command, 0o600);
  await assert.rejects(resolveExecutable(command, [second], []), denied);
  await symlink('cycle', join(first, 'cycle'));
  await assert.rejects(resolveExecutable('cycle', [first], []), { code: 'ELOOP' });
});

void test('grant projections retain only approved scopes and redact opaque details', () => {
  const mount: Capability = {
    id: 'api',
    kind: 'mount',
    scope: { readOnly: true, kind: 'tree', host: '/src', target: '/app' },
  };
  const plugin: Capability = { id: 'test', kind: 'plugin', scope: { version: '1', sha256: 'a' } };
  const image: Capability = {
    id: 'api',
    kind: 'imageSource',
    scope: { source: 'local' },
    detail: digest('value'),
  };
  const rows = [plugin, mount, image];
  assert.deepEqual(approvedMounts(rows), [{ id: 'api', source: '/src', target: '/app' }]);
  assert.deepEqual(approvedMounts([{ ...mount, scope: { ...mount.scope, readOnly: false } }]), []);
  assert.deepEqual(approvedPlugins(rows), [{ name: 'test', version: '1', sha256: 'a' }]);
  assert.deepEqual(approvedImageSources(rows), [image]);
  assert.deepEqual(summarizeCapabilities(rows), [plugin, mount, { ...image, detail: '[redacted]' }]);
  assert.equal(image.detail, digest('value'));
  for (const scope of [
    { ...mount.scope, host: 1 },
    { ...mount.scope, target: false },
  ])
    assert.throws(() => approvedMounts([{ ...mount, scope }]), { code: 'TRUST_MOUNT' });
  for (const scope of [{ version: 1 }, { version: '1', sha256: false }])
    assert.throws(() => approvedPlugins([{ ...plugin, scope }]), { code: 'TRUST_POLICY' });
  assert.ok(sameIdentity({ b: 2, a: 1 }, { a: 1, b: 2 }));
  assert.notEqual(digest(undefined), digest(null));
  requireCapabilities([{ capability: mount }], rows);
  assert.throws(
    () => requireCapabilities([{ capability: { ...mount, scope: { ...mount.scope, target: '/changed' } } }], rows),
    { code: 'TRUST_MOUNT' },
  );
});

void test('finite port choices and selected file inputs constrain the granted capabilities', async (t) => {
  const tree = await workspace(t);
  await writeFile(
    join(tree, 'sandbox.yaml'),
    JSON.stringify({
      apiVersion: 'sandbox/v1alpha1',
      source: { kind: 'overlay' },
      inputs: { port: { type: 'port', default: 5180 } },
      services: {
        api: {
          workload: {},
          run: 'native',
          argv: [process.execPath, 'app'],
          endpoint: { port: '${inputs.port}' },
        },
      },
    }),
  );
  const plan = await compilePlan({ tree });
  const dirs = [dirname(process.execPath)];
  const resolve = () => resolveCapabilities(plan, dirs, [tree]);
  const port = plan.inputs['port'];
  assert.ok(port);
  const rows = await resolve();
  assert.deepEqual(rows.find((row) => row.capability.kind === 'endpoint')?.capability.scope['port'], {
    input: 'port',
    domain: 'port',
  });
  port.value = 5270;
  await assert.rejects(resolve(), { code: 'TRUST_INPUT' });
  port.values = [5180, 5270];
  const updated = await resolve();
  assert.notDeepEqual(rows, updated);
  delete port.value;
  port.values = [];
  port.default = undefined;
  await assert.rejects(resolve(), { code: 'TRUST_NETWORK' });
  delete plan.inputs['port'];
  await assert.rejects(resolve(), { code: 'TRUST_POLICY' });
  plan.inputs['port'] = { ...port, default: 5180 };
  plan.inputs['cfg'] = { ...port, type: 'file', values: [false] };
  await assert.rejects(resolve(), { code: 'TRUST_INPUT' });
  plan.inputs['cfg'].values = ['sandbox.yaml'];
  const files = await resolve();
  assert.equal(files.filter((row) => row.capability.scope['use'] === 'fileInput').length, 1);
});
