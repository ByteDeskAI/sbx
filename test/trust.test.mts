import type { TestContext } from 'node:test';
import type { Authority } from '../src/trust/contracts.ts';
import type { RuntimeRecord } from '../src/wiring/bindings.ts';
import { field, json, listField, objectField, present, textField } from './json.mts';
type Workspace = Awaited<ReturnType<typeof workspace>>;
type Invocation = ReturnType<typeof cli>;
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));

const compose = (image = 'example.invalid/nectar/index:4', readOnly = true) => `services:
  index:
    image: ${image}
    volumes: [pages:/data:${readOnly ? 'ro' : 'rw'}]
volumes:
  pages:
`;

const manifest = {
  apiVersion: 'sandbox/v1alpha1',
  inputs: { catalog: { type: 'file', default: 'catalog.txt' } },
  services: {
    scanner: {
      run: 'native', workload: {}, argv: ['scan-nectar', '${inputs.catalog}', 'private-argument-marker'],
      watch: ['drafts'], endpoint: { port: 'auto' }, cwd: 'desk',
    },
  },
};

async function workspace(t: TestContext) {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), 'sbx-trust-')));
  t.after(() => rm(sandbox, { force: true, recursive: true }));
  const store = join(sandbox, 'grants');
  const executables = join(sandbox, 'executables');
  const tree = join(sandbox, 'primary');
  const linked = join(sandbox, 'linked');
  await mkdir(store, { mode: 0o700 });
  await Promise.all([mkdir(tree), mkdir(executables), mkdir(linked)]);
  const executable = join(executables, 'scan-nectar');
  // Identity fixtures only. The guard must never execute these files.
  await writeFile(executable, '#!/bin/sh\nexit 40\n', { mode: 0o700 });
  const env = {
    HOME: sandbox, XDG_CONFIG_HOME: sandbox, PATH: process.env['PATH'],
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(sandbox, 'empty-git-config'),
  };
  return { sandbox, tree, linked, executable, env, authority: {
    grantStore: store, launcher: bin, executableDirs: [executables] as const, linkedRoots: new Array<string>(),
  } };
}

async function configure(tree: string) {
  await mkdir(join(tree, 'desk'));
  await writeFile(join(tree, 'catalog.txt'), 'test catalog');
  await writeFile(join(tree, 'compose.yaml'), compose());
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(manifest));
}

function git({ tree, env }: Workspace, args: string[], input?: string) {
  const result = spawnSync('git', args, { cwd: tree, env, input, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function cli({ sandbox, env, authority }: Workspace, action: string, tree: string, args: string[] = []) {
  const result = spawnSync(process.execPath, [
    bin, 'trust', action, '--json', '--tree', tree, '--grant-store', authority.grantStore, ...args,
  ], { cwd: sandbox, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
  assert.ifError(result.error);
  return result;
}

function success(result: Invocation) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const value = json(result.stdout);
  assert.equal(field(value,'version'), 1);
  assert.ok(!result.stdout.includes('private-argument-marker'));
  return value;
}

function failure(result: Invocation, code: string) {
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(textField(json(result.stderr),'error','code'), code, result.stderr);
}

async function enroll(tree: string, authority: Authority) {
  const { reviewTrust, enrollTrust } = await import('../src/trust/index.ts');
  const { reviewId } = await reviewTrust({ tree }, authority);
  return enrollTrust({ tree }, authority, reviewId);
}

void test('one grant approves two registered linked worktrees without a TTY, including a new worktree', async (t) => {
  const fixture = await workspace(t);
  const { linked, sandbox } = fixture;
  git(fixture, ['init', '--template=']);
  const empty = git(fixture, ['mktree'], '');
  const revision = git(fixture, [
    '-c', 'user.name=Fixture Author', '-c', 'user.email=fixture@example.invalid',
    'commit-tree', empty, '-m', 'Temporary empty tree',
  ]);
  const one = join(linked, 'one');
  const two = join(linked, 'two');
  const outside = join(sandbox, 'linked-other');
  git(fixture, ['worktree', 'add', '--detach', one, revision]);
  await configure(one);
  fixture.authority.linkedRoots = [linked];
  const reviewArgs = ['--linked-root', linked, '--exec-dir', fixture.authority.executableDirs[0]];
  const review = success(cli(fixture, 'review', one, reviewArgs));
  assert.deepEqual(listField(review,'linkedRoots').map(row => textField(row,'path')), [linked]);
  assert.ok(listField(review,'capabilities').some(row => field(row,'kind') === 'image' && textField(row,'scope','image').includes('nectar')));
  assert.ok(listField(review,'capabilities').some(row => field(row,'kind') === 'executable' && field(row,'scope','path') === fixture.executable));
  assert.deepEqual(await readdir(fixture.authority.grantStore), []);

  const { grantId } = await enroll(one, fixture.authority);
  git(fixture, ['worktree', 'add', '--detach', two, revision]);
  git(fixture, ['worktree', 'add', '--detach', outside, revision]);
  await Promise.all([configure(two), configure(outside)]);
  await writeFile(join(two, 'catalog.txt'), 'ordinary file edit');
  for (const worktree of [one, two]) {
    const result = success(cli(fixture, 'check', worktree));
    assert.equal(field(result,'grantId'), grantId);
    assert.equal(field(result,'tree'), worktree);
    assert.deepEqual(field(result,'capabilities'), field(review,'capabilities'));
    t.diagnostic(JSON.stringify({ worktree, grantId, capabilities: field(result,'capabilities') }));
  }
  failure(cli(fixture, 'check', outside), 'TRUST_WORKTREE_LOCATION');

  const { withApprovedPlan } = await import('../src/trust/index.ts');
  const effects: string[] = [];
  await withApprovedPlan({ tree: two }, fixture.authority, ({ plan, executables }) => {
    effects.push(plan.inventory.tree.root);
    assert.ok(executables.some(({ path }) => path === fixture.executable));
  });
  assert.deepEqual(effects, [two]);
  const copied = join(linked, 'copy');
  await cp(one, copied, { recursive: true });
  await assert.rejects(withApprovedPlan({ tree: copied }, fixture.authority, () => effects.push('copied')), {
    code: 'INVALID_GIT_METADATA',
  });
  assert.deepEqual(effects, [two]);
  t.diagnostic('denials: TRUST_WORKTREE_LOCATION, INVALID_GIT_METADATA');
  assert.equal((await readdir(fixture.authority.grantStore)).length, 1);
});

void test('denies a copied root, escaped path, different binary, image, and widened mount before effects', async (t) => {
  const fixture = await workspace(t);
  const { tree, sandbox, executable, authority } = fixture;
  await configure(tree);
  await enroll(tree, authority);
  const { withApprovedPlan } = await import('../src/trust/index.ts');
  const effects: string[] = [];
  const run = (options = { tree }, trusted = authority) => withApprovedPlan(options, trusted, () => effects.push('recorded'));
  const reject = async (code: string, ...args: Parameters<typeof run>) => {
    await assert.rejects(run(...args), { code });
    assert.deepEqual(effects, []);
    t.diagnostic(code);
  };
  const copied = join(sandbox, 'copied');
  await cp(tree, copied, { recursive: true });
  await reject('TRUST_NOT_ENROLLED', { tree: copied });

  await rename(join(tree, 'desk'), join(sandbox, 'outside-desk'));
  await symlink(join(sandbox, 'outside-desk'), join(tree, 'desk'));
  await reject('PATH_OUTSIDE_TREE');
  await rm(join(tree, 'desk'));
  await rename(join(sandbox, 'outside-desk'), join(tree, 'desk'));

  await writeFile(executable, '#!/bin/sh\nexit 41\n');
  await reject('TRUST_EXECUTABLE');
  await writeFile(executable, '#!/bin/sh\nexit 40\n');

  const launcher = join(sandbox, 'other-launcher');
  await cp(bin, launcher);
  await reject('TRUST_LAUNCHER', { tree }, { ...authority, launcher });

  await writeFile(join(tree, 'compose.yaml'), compose('outside.invalid/nectar/index:4'));
  await reject('TRUST_IMAGE');
  await writeFile(join(tree, 'compose.yaml'), compose(undefined, false));
  await reject('TRUST_MOUNT');
  await writeFile(join(tree, 'compose.yaml'), compose());

  await writeFile(join(tree, 'new-catalog.txt'), 'new file');
  const changed = structuredClone(manifest);
  changed.inputs.catalog.default = 'new-catalog.txt';
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(changed));
  await reject('TRUST_PATH');
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(manifest));

  await run();
  assert.deepEqual(effects, ['recorded']);
});

void test('checks the approved values behind a typed reference, even when its spelling is unchanged', async (t) => {
  const fixture = await workspace(t);
  const { tree, authority } = fixture;
  await configure(tree);
  const document = structuredClone({ ...manifest, inputs: { ...manifest.inputs, format: { type: 'string', default: 'short' } } });
  document.services.scanner.argv.push('${inputs.format}');
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(document));
  await enroll(tree, authority);
  document.inputs.format.default = 'full';
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(document));

  const { withApprovedPlan } = await import('../src/trust/index.ts');
  const effects: string[] = [];
  await assert.rejects(withApprovedPlan({ tree }, authority, () => effects.push('recorded')), {
    code: 'TRUST_INPUT',
  });
  assert.deepEqual(effects, []);
  t.diagnostic('TRUST_INPUT');
});

void test('review is read-only, checkout policy is rejected, and operator mutations require a TTY', async (t) => {
  const fixture = await workspace(t);
  const { tree, sandbox, authority } = fixture;
  await configure(tree);
  const args = ['--exec-dir', authority.executableDirs[0]];
  const review = success(cli(fixture, 'review', tree, args));
  assert.match(textField(review,'reviewId'), /^[a-f0-9]{64}$/);
  failure(cli(fixture, 'check', tree), 'TRUST_NOT_ENROLLED');
  failure(cli(fixture, 'enroll', tree, args), 'TRUST_OPERATOR_REQUIRED');
  failure(cli(fixture, 'revoke', tree), 'TRUST_OPERATOR_REQUIRED');
  assert.deepEqual(await readdir(authority.grantStore), []);

  const { enrollTrust, revokeTrust } = await import('../src/trust/index.ts');
  await writeFile(join(tree, 'compose.yaml'), compose('example.invalid/nectar/index:5'));
  await assert.rejects(enrollTrust({ tree }, authority, textField(review,'reviewId')), { code: 'TRUST_REVIEW_CHANGED' });
  await writeFile(join(tree, 'compose.yaml'), compose());
  const { grantId } = await enrollTrust({ tree }, authority, textField(review,'reviewId'));

  const fake = join(tree, 'policy');
  await cp(authority.grantStore, fake, { recursive: true });
  failure(cli({ ...fixture, authority: { ...authority, grantStore: fake } }, 'check', tree), 'TRUST_STORE');
  const link = join(tree, 'policy-link');
  await symlink(authority.grantStore, link);
  failure(cli({ ...fixture, authority: { ...authority, grantStore: link } }, 'check', tree), 'TRUST_STORE');
  const copiedStore = join(sandbox, 'copy-of-store');
  await cp(authority.grantStore, copiedStore, { recursive: true });
  failure(cli({ ...fixture, authority: { ...authority, grantStore: copiedStore } }, 'check', tree), 'TRUST_STORE');
  await chmod(authority.grantStore, 0o755);
  failure(cli(fixture, 'check', tree), 'TRUST_STORE');
  await chmod(authority.grantStore, 0o700);

  await writeFile(join(tree, 'sandbox.yaml'), 'invalid manifest');
  const revoked = await revokeTrust(tree, authority);
  assert.equal(revoked.grantId, grantId);
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(manifest));
  failure(cli(fixture, 'check', tree), 'TRUST_NOT_ENROLLED');
});

void test('a grant records the provider type and version of each port the plan uses, and another one needs a new review', async (t) => {
  const fixture = await workspace(t);
  const { tree, sandbox, authority } = fixture;
  await configure(tree);
  const { reviewTrust, checkTrust, withApprovedPlan } = await import('../src/trust/index.ts');
  const { digest } = await import('../src/trust/identity.ts');
  const { builtinVersion } = await import('../src/run/providers.ts');
  assert.match(builtinVersion, /^\d+\.\d+\.\d+/);
  const docker = { type: 'docker', version: builtinVersion };
  const native = { type: 'native', version: builtinVersion };
  const withProviders = (runtime: RuntimeRecord, processes: RuntimeRecord = { instance: 'native', options: {}, ...native }) => ({ ...authority, providers: { runtime, processes } });

  // The review shows the instance behind each port. The grant holds the type and version only.
  const review = await reviewTrust({ tree }, authority);
  assert.deepEqual(review.providers, { runtime: { ...docker, instance: 'docker' }, processes: { ...native, instance: 'native' } });
  const { grantId } = await enroll(tree, authority);
  assert.equal(grantId, review.reviewId);
  const file = join(authority.grantStore, present((await readdir(authority.grantStore))[0]));
  const grant = objectField(json(await readFile(file, 'utf8')),'policy');
  assert.deepEqual(field(grant,'providers'), { runtime: docker, processes: native });

  // The instance name and its socket are machine facts. Another machine's name and path fit the same grant.
  const desk = withProviders({ instance: 'docker-desk', options: { socket: '/machine/desk.sock' }, ...docker });
  assert.equal((await checkTrust({ tree }, desk)).grantId, grantId);
  const shown = await reviewTrust({ tree }, desk);
  assert.equal(shown.reviewId, grantId);
  assert.equal(shown.providers['runtime']?.instance, 'docker-desk');
  assert.ok(!JSON.stringify(shown).includes('/machine/desk.sock'));

  // Another type or version on either port is outside the grant, and its review has another ID.
  const effects: string[] = [];
  for (const changed of [
    withProviders({ instance: 'docker', options: {}, type: 'podman', version: builtinVersion }),
    withProviders({ instance: 'docker', options: {}, type: 'docker', version: '99.0.0' }),
    withProviders({ instance: 'docker', options: {}, type: 'docker', version: null }),
    withProviders(desk.providers.runtime, { instance: 'native', options: {}, type: 'jail', version: builtinVersion }),
    withProviders(desk.providers.runtime, { instance: 'native', options: {}, type: 'native', version: '99.0.0' }),
  ]) {
    await assert.rejects(checkTrust({ tree }, changed), { code: 'TRUST_PROVIDER' });
    await assert.rejects(withApprovedPlan({ tree }, changed, () => effects.push('ran')), { code: 'TRUST_PROVIDER' });
    assert.notEqual((await reviewTrust({ tree }, changed)).reviewId, grantId);
  }
  assert.deepEqual(effects, []);

  // The command resolves the machine's settings: an instance defined there appears in the review.
  await mkdir(join(sandbox, 'sbx'));
  await writeFile(join(sandbox, 'sbx', 'config.yaml'), 'apiVersion: sbx.config/v1alpha1\n' +
    'providers:\n  docker-desk: {type: docker, socket: /machine/desk.sock}\nbindings:\n  runtime: docker-desk\n');
  const args = ['--exec-dir', authority.executableDirs[0]];
  const listed = success(cli(fixture, 'review', tree, args));
  assert.deepEqual(field(listed,'providers','runtime'), { ...docker, instance: 'docker-desk' });
  assert.equal(textField(listed,'reviewId'), grantId);
  assert.equal(field(success(cli(fixture, 'check', tree)),'grantId'), grantId);

  // A grant written before providers were recorded stands for the built-in types.
  const { providers, ...policy } = grant;
  const rewrite = (changed: object) => writeFile(file, JSON.stringify({ grantId: digest(changed), policy: changed }));
  await rewrite(policy);
  for (const current of [authority, desk]) assert.equal((await checkTrust({ tree }, current)).grantId, digest(policy));
  assert.notEqual(digest(policy), grantId);
  await assert.rejects(checkTrust({ tree }, withProviders({ instance: 'podman', options: {}, type: 'podman', version: '5.0.0' })),
    { code: 'TRUST_PROVIDER' });
  // A grant that names providers must name every port the plan uses, in a valid shape.
  await rewrite({ ...policy, providers: { runtime: docker } });
  await assert.rejects(checkTrust({ tree }, authority), { code: 'TRUST_PROVIDER' });
  await rewrite({ ...policy, providers: { runtime: { type: 7 } } });
  await assert.rejects(checkTrust({ tree }, authority), { code: 'TRUST_POLICY' });

  // Even a matching digest cannot make malformed authority records valid.
  for (const fields of [
    { linkedRoots: [{ path: '/tmp' }] },
    { capabilities: [{ kind: 'plugin', id: 'example', scope: [] }] },
    { providers: { runtime: { ...docker, executables: { tool: { path: 'relative', sha256: 'bad' } } } } },
  ]) {
    await rewrite({ ...policy, ...fields });
    await assert.rejects(checkTrust({ tree }, authority), { code: 'TRUST_POLICY' });
  }

  // A port the plan does not use is not recorded, and its provider does not matter.
  await rm(join(tree, 'sandbox.yaml'));
  const containers = await reviewTrust({ tree }, authority);
  assert.deepEqual(containers.providers, { runtime: { ...docker, instance: 'docker' } });
  await enroll(tree, authority);
  await checkTrust({ tree }, withProviders(desk.providers.runtime, { instance: 'native', options: {}, type: 'jail', version: '1.0.0' }));
});
