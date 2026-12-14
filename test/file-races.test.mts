import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readTree } from '../src/tree.ts';
import { defaultLimits, scanTree } from '../src/detect/scan.ts';
import { snapshotContext } from '../src/images/context.ts';
import { machineSettings, readSettings, sharedSettings } from '../src/wiring/settings.ts';

async function fixture(t: TestContext): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'sbx-files-')));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

const failures = [new Error('unclassified'), Object.assign(new Error('io'), { code: 'EIO' }),
  Object.assign(new Error('numeric'), { code: 5 }), 'interrupted'];

void test('an inaccessible scan root is skipped but unexpected directory and open errors propagate', async t => {
  const root = await fixture(t);
  await fs.writeFile(join(root, 'source'), 'bytes');
  const scan = await scanTree(root, defaultLimits);
  let failure: unknown = Object.assign(new Error('unreadable'), { code: 'EACCES' });
  const deny = async (): Promise<never> => { throw failure; };
  const listing = t.mock.method(fs, 'readdir', deny);
  syncBuiltinESMExports();
  assert.deepEqual((await scanTree(root, defaultLimits)).files, []);
  for (failure of failures) await assert.rejects(scanTree(root, defaultLimits), (value: unknown) => value === failure);
  listing.mock.restore();
  t.mock.method(fs, 'open', deny);
  syncBuiltinESMExports();
  for (failure of failures) {
    await assert.rejects(scan.read('source'), (value: unknown) => value === failure);
    await assert.rejects(snapshotContext(root), (value: unknown) => value === failure);
  }
  failure = Object.assign(new Error('gone'), { code: 'ENOENT' });
  await assert.rejects(snapshotContext(root), { code: 'IMAGE_CONTEXT_CHANGED' });
});

void test('a listed source becoming a directory or changing size cannot be copied', async t => {
  const root = await fixture(t);
  const path = join(root, 'source');
  await fs.writeFile(path, 'bytes');
  const scan = await scanTree(root, defaultLimits);
  const open = fs.open;
  let directory = true;
  t.mock.method(fs, 'open', async () => {
    const handle = await open(directory ? root : path, 'r');
    if (!directory) t.mock.method(handle, 'readFile', async () => Buffer.from('shorter'));
    return handle;
  });
  syncBuiltinESMExports();
  assert.equal(await scan.read('source'), null);
  await assert.rejects(snapshotContext(root), { code: 'IMAGE_CONTEXT_CHANGED' });
  directory = false;
  await assert.rejects(snapshotContext(root), { code: 'IMAGE_CONTEXT_CHANGED' });
});

void test('tree, worktree and settings lookup propagate I/O failures at each boundary', async t => {
  const root = await fixture(t);
  const marker = join(root, '.git');
  const configHome = join(root, 'config');
  const global = machineSettings({ configHome });
  const shared = join(root, sharedSettings);
  for (const path of [global, shared]) {
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.writeFile(path, 'apiVersion: sbx.config/v1alpha1');
  }
  const common = join(root, 'common');
  await fs.writeFile(marker, 'gitdir: common/worktrees/example');
  const { lstat, realpath } = fs;
  let failAt = '';
  let failure: unknown;
  t.mock.method(fs, 'lstat', async (path: string) => {
    if (path === failAt && path !== global && path !== shared) throw failure;
    return lstat(path);
  });
  t.mock.method(fs, 'realpath', async (path: string) => {
    if (path === failAt || path === marker && failAt === 'pointer') throw failure;
    return realpath(path);
  });
  syncBuiltinESMExports();
  for (failure of failures) {
    for (failAt of [root, marker, common, 'pointer']) {
      await assert.rejects(readTree(root), (value: unknown) => value === failure);
    }
    for (failAt of [global, shared]) {
      await assert.rejects(readSettings({ root, configHome }), (value: unknown) => value === failure);
    }
  }
  failAt = 'pointer';
  failure = Object.assign(new Error('gone'), { code: 'ENOENT' });
  await assert.rejects(readTree(root), { code: 'INVALID_GIT_METADATA' });
  failAt = '';
  await fs.writeFile(common, 'not a directory');
  await assert.rejects(readTree(root), { code: 'INVALID_GIT_METADATA' });
});

void test('draft creation distinguishes a concurrent writer from filesystem failure', async t => {
  const { writeDraft } = await import('../src/detect/propose.ts');
  const root = await fixture(t);
  let failure: unknown;
  const deny = async (): Promise<never> => { throw failure; };
  const mkdir = t.mock.method(fs, 'mkdir', deny);
  syncBuiltinESMExports();
  for (failure of failures) await assert.rejects(writeDraft(root, 'draft'), (value: unknown) => value === failure);
  mkdir.mock.restore();
  t.mock.method(fs, 'open', deny);
  syncBuiltinESMExports();
  for (failure of failures) await assert.rejects(writeDraft(root, 'draft'), (value: unknown) => value === failure);
  failure = Object.assign(new Error('concurrent writer'), { code: 'EEXIST' });
  await assert.rejects(writeDraft(root, 'draft'), { code: 'CONFIG_EXISTS' });
  assert.deepEqual(await fs.readdir(join(root, '.sbx')), []);
});

void test('plugin hashing rejects a substituted file and directory membership changes', async t => {
  const { hashTree } = await import('../src/plugins/tree.ts');
  const root = await fixture(t);
  const path = join(root, 'entry');
  await fs.writeFile(path, 'command');
  await assert.rejects(hashTree(path), { code: 'PLUGIN_INVALID' });
  const { open } = fs;
  const substitute = t.mock.method(fs, 'open', async () => open(root, 'r'));
  syncBuiltinESMExports();
  await assert.rejects(hashTree(root), { code: 'PLUGIN_CHANGED' });
  substitute.mock.restore();
  const replaced = t.mock.method(fs, 'open', async () => {
    await fs.rename(path, join(root, 'renamed'));
    return open(join(root, 'renamed'), 'r');
  });
  syncBuiltinESMExports();
  await assert.rejects(hashTree(root), { code: 'PLUGIN_CHANGED' });
  replaced.mock.restore();
  let failure: unknown;
  t.mock.method(fs, 'open', async () => { throw failure; });
  syncBuiltinESMExports();
  for (failure of failures) await assert.rejects(hashTree(root), (value: unknown) => value === failure);
});
