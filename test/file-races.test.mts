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

void test('discovery and plugin entry points keep unexpected storage failures distinct from absent input', async t => {
  const { insideTree } = await import('../src/frontends/scan.ts');
  const { cue } = await import('../src/frontends/cue.ts');
  const { installedPlugin } = await import('../src/plugins/store.ts');
  const { readManifest } = await import('../src/plugins/manifest.ts');
  const { detect } = await import('../src/detect/index.ts');
  const { seedDatabase } = await import('../src/seed/index.ts');
  const root = await fixture(t);
  const file = join(root, 'test.cue');
  await fs.mkdir(join(root, 'cue.mod'));
  await fs.writeFile(join(root, 'cue.mod/module.cue'), 'module: "example.invalid/sample"');
  await fs.writeFile(file, 'package app');
  const { lstat, realpath } = fs;
  const store = join(root, 'store');
  const recipes = join(root, '.sbx/recipes');
  const pkg = join(root, 'cue.mod/pkg');
  let failure: unknown;
  t.mock.method(fs, 'realpath', async (path: string) => {
    if (path === store || path === file) throw failure;
    return realpath(path);
  });
  t.mock.method(fs, 'lstat', async (path: string) => {
    if (path === recipes || path === pkg) throw failure;
    return lstat(path);
  });
  t.mock.method(fs, 'open', async () => { throw failure; });
  syncBuiltinESMExports();
  for (failure of failures) {
    const same = (value: unknown) => value === failure;
    await assert.rejects(insideTree(root, file, 'file', file, '', 0), same);
    await assert.rejects(cue.render({ root, file, maxBytes: 1024, scratch: root, tool: join(root, 'missing'), location: { file } }), same);
    await assert.rejects(installedPlugin(root, 'example'), same);
    await assert.rejects(readManifest(root), same);
    await assert.rejects(detect({ tree: root }), same);
    if (!(failure instanceof Error && 'code' in failure && typeof failure.code === 'string')) {
      await assert.rejects(seedDatabase('fixture', { rows: 1, schemas: [], tables: {} }, { seed: 1, tables: [] },
        () => assert.fail('unexpected execution'), AbortSignal.timeout(1000), 1000, { store }), same);
    }
  }
});

void test('unreadable local tools cannot be selected by a harness, SPI executor or kubectl pin', async t => {
  const { invokeExecTransport } = await import('../src/spi/container.ts');
  const { resolveHarnessChain } = await import('../src/agent/index.ts');
  const { openKubectl } = await import('../src/run/kubernetes/kubectl.ts');
  const configHome = await fixture(t);
  const command = join(configHome, 'absent');
  await fs.mkdir(join(configHome, 'sbx'));
  await fs.writeFile(machineSettings({ configHome }), JSON.stringify({ apiVersion: 'sbx.config/v1alpha1',
    ai: { harnesses: { fixture: { type: 'acp', command: [command] } } } }));
  const { realpath } = fs;
  let failure: unknown;
  t.mock.method(fs, 'realpath', async (path: string) => {
    if (path === command) throw failure;
    return realpath(path);
  });
  syncBuiltinESMExports();
  for (failure of failures) {
    const invoke = () => resolveHarnessChain(undefined, { configHome, env: {} }, { harness: 'fixture' });
    if (failure instanceof Error) {
      const candidate = (await invoke()).candidates[0];
      assert.ok(candidate && !candidate.available);
      assert.equal(candidate.code, 'AGENT_UNAVAILABLE');
    } else await assert.rejects(invoke(), (value: unknown) => value === failure);
    await assert.rejects(openKubectl({ kubectl: command, context: 'sample' }).pin(), (value: unknown) => value === failure);
    const reply = await invokeExecTransport({ contract: 'harness-discovery@1', id: 'fixture', exec: { command } }, 'detect', {});
    assert.ok(!reply.ok);
    assert.equal(reply.error.code, 'UNAVAILABLE');
    assert.equal(reply.error.message, failure instanceof Error ? failure.message : 'Provider unavailable.');
  }
});


void test('macOS inventory does not launch developer-tool placeholders or probe outside its selected path', async t => {
  const { scanMachine } = await import('../src/detect/machine.ts');
  const root = await fixture(t);
  const tree = join(root, 'tree');
  const bin = join(root, 'bin');
  await fs.mkdir(tree);
  await fs.mkdir(bin);
  const { realpath, stat, readdir, access } = fs;
  const tools = ['java', 'python3', 'pip3', 'node'];
  for (const tool of tools) await fs.writeFile(join(bin, tool), '', { mode: 0o700 });
  const fake = (path: string) => tools.find(tool => path === '/usr/bin/' + tool);
  t.mock.method(fs, 'realpath', async (path: string) => {
    const tool = tools.find(item => path === join(bin, item));
    return tool ? '/usr/bin/' + tool : realpath(path);
  });
  t.mock.method(fs, 'stat', async (path: string) => {
    if (path === '/Applications/Xcode.app' || path === '/Library/Developer/CommandLineTools') throw new Error('missing');
    return stat(fake(path) ? join(bin, fake(path) ?? '') : path);
  });
  t.mock.method(fs, 'readdir', async (path: string) => path.endsWith('/JavaVirtualMachines') ? [] : readdir(path));
  t.mock.method(fs, 'access', async (path: string) => access(fake(path) ? join(bin, fake(path) ?? '') : path));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.ok(platform);
  syncBuiltinESMExports();
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  try {
    const calls: string[] = [];
    const report = await scanMachine({ tree, wiring: { configHome: root }, env: { PATH: bin },
      run: async path => { calls.push(path); return 'v24.0.0'; } });
    assert.deepEqual(calls, [join(bin, 'node')]);
    assert.deepEqual(Object.keys(report.runtimes), ['node']);
    assert.deepEqual(report.managers, {});
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});
