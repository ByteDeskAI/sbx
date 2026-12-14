import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { chmod, link, mkdir, mkdtemp, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { packageHash } from '../src/trust/package.ts';
import { openStore, readGrant, saveGrant } from '../src/trust/store.ts';
import { identifyCheckout, digest } from '../src/trust/identity.ts';
import { trustCommand } from '../src/trust/cli.ts';
import { compilePlan } from '../src/plan/compiler.ts';
import { resolveCapabilities } from '../src/trust/capabilities.ts';

async function root(t: TestContext): Promise<string> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-trust-package-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}

void test('package snapshots hash large files and constrain executable links to the staged root', async (t) => {
  const base = await root(t);
  const changed = { code: 'TRUST_LAUNCHER' };
  await assert.rejects(packageHash(base), changed);
  for (const name of ['README.md', 'LICENSE', 'NOTICE.md', 'package.json', 'capabilities.json'])
    await writeFile(join(base, name), name);
  for (const dir of ['bin', 'src', 'schema', 'node_modules']) await mkdir(join(base, dir));
  const file = join(base, 'src', 'large.ts');
  await writeFile(file, Buffer.alloc(1024 * 1024 + 1));
  const first = await packageHash(base);
  await writeFile(file, Buffer.alloc(1024 * 1024 + 1, 1));
  const second = await packageHash(base);
  assert.notEqual(second, first);
  const alias = join(base, 'node_modules', 'alias');
  await symlink('../src/large.ts', alias);
  assert.notEqual(await packageHash(base), second);
  await unlink(alias);
  await symlink('../../outside', alias);
  await assert.rejects(packageHash(base), changed);
  await unlink(alias);
  await symlink('large.ts', join(base, 'src', 'alias'));
  await assert.rejects(packageHash(base), changed);
});

void test('grant store rejects missing, linked, malformed, oversized and non-private records', async (t) => {
  const base = await root(t),
    tree = join(base, 'tree'),
    directory = join(base, 'store');
  await mkdir(tree);
  await mkdir(directory, { mode: 0o700 });
  const store = await openStore(directory, [tree]);
  const family = await identifyCheckout({ kind: 'directory', root: tree });
  const path = join(directory, digest(family) + '.json');
  const invalid = { code: 'TRUST_POLICY' };
  await assert.rejects(readGrant(store, family), { code: 'TRUST_NOT_ENROLLED' });
  await writeFile(path, '{', { mode: 0o600 });
  await assert.rejects(readGrant(store, family), invalid);
  await writeFile(path, '{}');
  await assert.rejects(readGrant(store, family), invalid);
  await chmod(path, 0o644);
  await assert.rejects(readGrant(store, family), invalid);
  await chmod(path, 0o600);
  const other = join(directory, 'other');
  await link(path, other);
  await assert.rejects(readGrant(store, family), invalid);
  await unlink(other);
  await writeFile(path, 'x'.repeat(1024 * 1024 + 1));
  await assert.rejects(readGrant(store, family), invalid);
  await unlink(path);
  const executable = { ...store, sha256: '0'.repeat(64) };
  await assert.rejects(
    saveGrant(
      store,
      {
        version: 1,
        store,
        family,
        launcher: { ...executable, packageSha256: executable.sha256, node: { ...executable, version: '24' } },
        linkedRoots: [],
        executableDirs: [],
        capabilities: [{ kind: 'image', id: 'app', scope: { image: 'x'.repeat(1024 * 1024) } }],
      },
      'grant',
    ),
    invalid,
  );
  assert.deepEqual(await readdir(directory), []);
});

void test('review is read-only and changes require a terminal', async (t) => {
  const base = await root(t),
    tree = join(base, 'tree'),
    store = join(base, 'store');
  await mkdir(tree);
  await mkdir(store, { mode: 0o700 });
  await writeFile(join(tree, 'compose.yaml'), 'services: { api: { image: app } }');
  const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
  const options = { tree, 'grant-store': store };
  await assert.rejects(trustCommand('review', options), { code: 'TRUST_LAUNCHER' });
  await assert.rejects(trustCommand('review', { ...options, 'linked-root': [base] }, launcher), {
    code: 'TRUST_WORKTREE_LOCATION',
  });
  const review = await trustCommand('review', options, launcher);
  assert.ok('reviewId' in review);
  await assert.rejects(trustCommand('check', options, launcher), { code: 'TRUST_NOT_ENROLLED' });
  const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  try {
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    for (const action of ['enroll', 'revoke'] as const)
      await assert.rejects(trustCommand(action, options, launcher), { code: 'TRUST_OPERATOR_REQUIRED' });
  } finally {
    if (tty) Object.defineProperty(process.stdin, 'isTTY', tty);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
  }
  assert.deepEqual(await readdir(store), []);
});

void test('capabilities bind a probe executable and deduplicate secret references for each check', async (t) => {
  const tree = await root(t);
  const token = '${secrets.TEST_NAME}';
  const argv = [process.execPath, 'probe', token];
  await writeFile(
    join(tree, 'sandbox.yaml'),
    JSON.stringify({
      apiVersion: 'sandbox/v1alpha2',
      source: { kind: 'overlay' },
      services: { api: { run: 'native', argv, probe: { kind: 'argv', argv } } },
      checks: { read: { argv: [...argv, 'prefix' + token], environment: { NAME: token } } },
    }),
  );
  const plan = await compilePlan({ tree });
  const resolve = () => resolveCapabilities(plan, [dirname(process.execPath)], [tree]);
  const rows = (await resolve()).map((r) => r.capability);
  assert.equal(rows.filter((r) => r.kind === 'secret' && r.id === 'read').length, 1);
  assert.ok(rows.some((r) => r.kind === 'executable' && r.scope['phase'] === 'probe'));
  const check = plan.capabilities.checks[0];
  assert.ok(check);
  check.executable = false;
  await assert.rejects(resolve(), { code: 'TRUST_EXECUTABLE' });
  const probe = plan.capabilities.probes[0]?.probe;
  assert.ok(probe);
  probe.argv = ['uncompiled'];
  await assert.rejects(resolve(), /literal executable/);
});
