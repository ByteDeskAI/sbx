import type { Session } from '../src/plugins/methods.ts';
import type { TestContext } from 'node:test';
import type { HostOptions, PluginSession } from '../src/plugins/host.ts';
import { addedData, approval, enrollment, environment, failure, hanging, initData, listedData, planData, reviewData, testedData } from './plugin-replies.ts';

type Change = (directory: string) => void | Promise<unknown>;
function coded(error: unknown): error is Error & { code: string; plugin?: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' &&
    (!('plugin' in error) || typeof error.plugin === 'string');
}
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFile, chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, truncate, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { commands, dispatch } from '../src/commands/index.ts';
import { compilePlan } from '../src/plan/compiler.ts';
import { conformanceSuites, testPlugin } from '../src/plugins/check.ts';
import { pluginLimits, startPlugin } from '../src/plugins/host.ts';
import { readManifest } from '../src/plugins/manifest.ts';
import { pluginProvider, pluginRegistry } from '../src/plugins/provider.ts';
import { ports } from '../src/plugins/protocol.ts';
import { addPlugin as install, conformancePassed, installedPlugin, listPlugins, recordConformance } from '../src/plugins/store.ts';
import { hashTree } from '../src/plugins/tree.ts';
import { readSource, sourceReaders } from '../src/sources/index.ts';
import { defaultPluginStore } from '../src/stores.ts';
import { checkTrust, enrollTrust, reviewTrust } from '../src/trust/index.ts';

const project = fileURLToPath(new URL('../', import.meta.url));
const bin = join(project, 'bin', 'sbx.ts');
const fixtures = join(project, 'test', 'fixtures', 'plugins');
const procfile = join(fixtures, 'procfile-reader');
const overlay = { apiVersion: 'sandbox/v1alpha1', source: { kind: 'plugin', reader: 'procfile-reader' } };

// These tests are about the host. Each install is marked as passed, as `plugin test` would mark it.
// The conformance gate has its own tests in plugin-kinds.test.mts.
async function addPlugin(store: string, directory: string) {
  const plugin = await install(store, directory);
  await recordConformance(store, plugin);
  return plugin;
}

async function sandbox(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-plugins-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tree = join(root, 'tree');
  await mkdir(tree);
  return { root, tree, store: join(root, 'store') };
}

// Installs a copy of the faulty reader whose manifest passes one mode to the script.
async function faulty(t: TestContext, mode: string, installer: typeof addPlugin = addPlugin) {
  const { root, tree, store } = await sandbox(t);
  const source = join(root, 'faulty-reader');
  await cp(join(fixtures, 'faulty-reader'), source, { recursive: true });
  const manifest = await readFile(join(source, 'sbx-plugin.yaml'), 'utf8');
  await writeFile(join(source, 'sbx-plugin.yaml'), manifest.replace('main.mts, ok', `main.mts, ${mode}`));
  await installer(store, source);
  return { ...await installedPlugin(store, 'faulty-reader'), store, tree };
}

async function read(session: PluginSession) {
  const method = ports.reader.methods.read;
  assert.ok(method);
  const result = await session.call('read', { files: { Procfile: 'web: serve\n' } }, method);
  assert.ok(result && typeof result === 'object' && 'workloads' in result && Array.isArray(result.workloads));
  const workloads: unknown[] = result.workloads;
  return { ...result, workloads };
}

async function cli(...argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await dispatch(commands, argv, { launcher: bin, out: (text) => stdout.push(text), err: (text) => stderr.push(text) });
  const result: unknown = stdout[0] ? JSON.parse(stdout[0]) : undefined;
  return { exitCode, result, error: stderr[0] ? failure(JSON.parse(stderr[0])).error : undefined };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !coded(error) || error.code !== 'ESRCH';
  }
};

void test('add, ls, test and remove manage the machine store, and a repo can only ask by name', async (t) => {
  const { tree, store } = await sandbox(t);
  await writeFile(join(tree, 'Procfile'), 'web: node server.js\nworker: node worker.js --fast\n');
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({
    ...overlay, services: { web: { run: 'native', argv: ['node', 'server.js'] }, worker: { run: 'exclude', reason: 'not needed here' } },
  }));
  const flags = ['--plugin-store', store];
  assert.deepEqual((await cli('plugin', 'ls', ...flags)).result, { version: 1, plugins: [] });
  // The overlay names a reader. Nothing installs it from the repo.
  const missing = await cli('plan', '--tree', tree, ...flags);
  assert.equal(missing.exitCode, 2);
  assert.equal(missing.error?.code, 'PLUGIN_NOT_INSTALLED');
  assert.equal(missing.error?.location?.file, 'sandbox.yaml');
  assert.deepEqual(await readdir(tree), ['Procfile', 'sandbox.yaml']);

  const { added } = addedData((await cli('plugin', 'add', procfile, ...flags)).result);
  const { sha256 } = await hashTree(procfile);
  assert.deepEqual(added, {
    name: 'procfile-reader', kind: 'reader', version: '0.1.0', sha256, source: procfile, directory: join(store, 'procfile-reader'),
  });
  assert.deepEqual((await readdir(store)).sort(), ['procfile-reader', 'procfile-reader.json']);
  assert.deepEqual((await readdir(added.directory)).sort(), ['main.mts', 'sbx-plugin.yaml']);
  assert.equal((await hashTree(added.directory)).sha256, sha256);
  assert.deepEqual((await cli('plugin', 'ls', ...flags)).result, { version: 1, plugins: [{ ...added, tested: false }] });
  assert.equal((await cli('plugin', 'add', procfile, ...flags)).error?.code, 'PLUGIN_EXISTS');

  const tested = await cli('plugin', 'test', 'procfile-reader', ...flags);
  assert.equal(tested.exitCode, 0);
  assert.deepEqual(tested.result, {
    version: 1, name: 'procfile-reader', kind: 'reader', pluginVersion: '0.1.0', sha256,
    checks: ['initialize', 'unknown-method', 'read-repeatable', 'shutdown', 'conformance/rows'].map((id) => ({ id, status: 'passed' })),
    conformance: 'ran', suite: 1, skipped: testedData(tested.result).skipped, selectable: true,
  });
  assert.equal(testedData(tested.result).skipped.length, 1);

  const { exitCode, result } = await cli('plan', '--explain', '--tree', tree, ...flags);
  assert.equal(exitCode, 0);
  const plan = planData(result);
  assert.deepEqual(plan.inventory.source, {
    kind: 'plugin', reader: 'procfile-reader', version: '0.1.0', sha256, reads: ['Procfile'], files: ['Procfile'],
  });
  assert.deepEqual(plan.inventory.workloads.map(({ id, role, location }) => [id, role, location]), [
    ['web', 'long-running', { file: 'Procfile', line: 1, column: 1 }],
    ['worker', 'long-running', { file: 'Procfile', line: 2, column: 1 }],
  ]);
  assert.deepEqual(plan.workloads.map(({ id, run }) => [id, run]), [['web', 'native'], ['worker', 'exclude']]);
  await rm(join(tree, 'sandbox.yaml'));
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(overlay));
  assert.deepEqual(initData((await cli('init', '--tree', tree, ...flags)).result).overlay.source, overlay.source);

  assert.deepEqual((await cli('plugin', 'remove', 'procfile-reader', ...flags)).result, { version: 1, removed: { name: 'procfile-reader' } });
  assert.deepEqual(await readdir(store), []);
  assert.equal((await cli('plugin', 'remove', 'procfile-reader', ...flags)).error?.code, 'PLUGIN_NOT_INSTALLED');
  assert.equal((await cli('plugin', 'test', 'procfile-reader', ...flags)).error?.code, 'PLUGIN_NOT_INSTALLED');
  for (const argv of [['plugin'], ['plugin', 'ls', 'extra'], ['plugin', 'add'], ['plugin', 'install', procfile], ['plugin', 'ls', '--tree', tree]]) {
    assert.equal((await cli(...argv)).error?.code, 'INVALID_ARGUMENT', argv.join(' '));
  }
});

void test('the installed command runs the plug-in commands against the default store under XDG_CONFIG_HOME', async (t) => {
  const { root } = await sandbox(t);
  const env = { PATH: process.env['PATH'], HOME: root, XDG_CONFIG_HOME: join(root, 'config') };
  const run = (...argv: string[]) => spawnSync(process.execPath, [bin, 'plugin', ...argv], { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
  const added = run('add', procfile);
  assert.equal(added.status, 0, added.stderr);
  assert.equal(addedData(JSON.parse(added.stdout)).added.directory, join(root, 'config', 'sbx', 'plugins', 'procfile-reader'));
  assert.deepEqual(listedData(JSON.parse(run('ls').stdout)).plugins.map(({ name }) => name), ['procfile-reader']);
  const tested = run('test', 'procfile-reader');
  assert.equal(tested.status, 0, tested.stderr);
  assert.ok(testedData(JSON.parse(tested.stdout)).checks.every(({ status }) => status === 'passed'));
  assert.equal(run('remove', 'procfile-reader').status, 0);
  const previous = process.env['XDG_CONFIG_HOME'];
  t.after(() => (previous === undefined ? delete process.env['XDG_CONFIG_HOME'] : (process.env['XDG_CONFIG_HOME'] = previous)));
  process.env['XDG_CONFIG_HOME'] = join(root, 'config');
  assert.equal(defaultPluginStore(), join(root, 'config', 'sbx', 'plugins'));
  process.env['XDG_CONFIG_HOME'] = 'relative';
  assert.match(defaultPluginStore(), /\/\.config\/sbx\/plugins$/);
});

void test('a reader plug-in fills the source reader port and gets file text, never a path', async (t) => {
  const { root, tree, store } = await sandbox(t);
  await addPlugin(store, procfile);
  const plugins = { store };
  const request = { kind: 'plugin', reader: 'procfile-reader' };
  assert.deepEqual(sourceReaders.types().filter((type) => type !== 'broken-test'), ['compose', 'overlay']);
  const readers = await pluginRegistry(store, 'reader');
  assert.deepEqual(readers.types(), ['procfile-reader']);
  assert.equal(readers.port, 'source reader plug-in');
  await assert.rejects(readSource(tree, request, { plugins }), { code: 'SOURCE_NOT_FOUND' });

  await writeFile(join(tree, 'Procfile'), 'web: node server.js\n');
  const { sha256 } = await hashTree(procfile);
  assert.deepEqual(await readSource(tree, request, { plugins }), {
    source: { kind: 'plugin', reader: 'procfile-reader', version: '0.1.0', sha256, reads: ['Procfile'], files: ['Procfile'] },
    workloads: [{
      id: 'web', role: 'long-running', location: { file: 'Procfile', line: 1, column: 1 }, profile: { anyOf: [] }, ports: [],
      dependencies: [], storage: [], environment: [], environmentFiles: [], command: ['node', 'server.js'],
    }],
    storage: [],
  });
  await assert.rejects(readSource(tree, { kind: 'plugin', reader: 'absent-reader' }, { plugins }), { code: 'PLUGIN_NOT_INSTALLED' });
  await assert.rejects(readSource(tree, request, { plugins: { store: join(root, 'nowhere') } }), { code: 'PLUGIN_NOT_INSTALLED' });

  // The core reads the file itself and follows no link out of the tree.
  await writeFile(join(root, 'outside'), 'stolen: cat secret\n');
  await rm(join(tree, 'Procfile'));
  await symlink(join(root, 'outside'), join(tree, 'Procfile'));
  await assert.rejects(readSource(tree, request, { plugins }), { code: 'PATH_OUTSIDE_TREE' });
  await rm(join(tree, 'Procfile'));
  await writeFile(join(tree, 'Procfile'), 'web: node server.js\n');

  // A store inside the checkout would let a clone install its own plug-ins.
  const smuggled = join(tree, '.sbx', 'plugins');
  await addPlugin(smuggled, procfile);
  await assert.rejects(readSource(tree, request, { plugins: { store: smuggled } }), { code: 'PLUGIN_STORE' });
  await chmod(store, 0o777);
  await assert.rejects(readSource(tree, request, { plugins }), { code: 'PLUGIN_STORE' });
  await chmod(store, 0o700);

  // The overlay schema takes the reader's name with the plug-in kind only.
  for (const source of [{ kind: 'plugin' }, { kind: 'plugin', reader: 'procfile-reader', path: 'Procfile' }, { kind: 'compose', reader: 'x' },
    { kind: 'plugin', reader: '../escape' }]) {
    await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({ ...overlay, source }));
    await assert.rejects(compilePlan({ tree, plugins }), { code: 'INVALID_OVERLAY' }, JSON.stringify(source));
  }
});

void test('the reply is checked by schema and against the request before the core uses it', async (t) => {
  for (const mode of ['schema', 'outside', 'duplicate']) {
    const { tree, store } = await faulty(t, mode);
    await writeFile(join(tree, 'Procfile'), 'web: serve\n');
    await assert.rejects(readSource(tree, { kind: 'plugin', reader: 'faulty-reader' }, { plugins: { store } }),
      (error) => coded(error) && error.code === 'PLUGIN_RESPONSE' && error.plugin === 'faulty-reader', mode);
  }
  const { tree, store } = await faulty(t, 'ok');
  await writeFile(join(tree, 'Procfile'), 'web: serve\n');
  const { workloads } = await readSource(tree, { kind: 'plugin', reader: 'faulty-reader' }, { plugins: { store } });
  assert.deepEqual(workloads.map(({ id, command }) => [id, command]), [['web', ['serve']]]);
});

void test('the handshake refuses another protocol version, name or method list', async (t) => {
  const installed = await faulty(t, 'ok');
  await assert.rejects(startPlugin(installed, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  const session = await startPlugin(installed);
  assert.deepEqual(session.methods, ['read']);
  assert.equal(session.manifest.name, 'faulty-reader');
  assert.deepEqual(await read(session), { workloads: [{ id: 'web', role: 'service', argv: ['serve'], location: { file: 'Procfile', line: 1 } }] });
  await assert.rejects(async () => {
    // Exercise the JavaScript caller that omits the required validator.
    const reply: unknown = Reflect.apply(session.call, session, ['read', {}]);
    await reply;
  }, TypeError);
  await assert.rejects(session.call('seed', {}, { validate: (value): value is object => !!value && typeof value === 'object' }), { code: 'PLUGIN_PROTOCOL' });
  await assert.rejects(session.call('seed', {}, { validate: (value): value is object => !!value && typeof value === 'object', probe: true }), { code: 'PLUGIN_ERROR', rpcCode: -32601 });
  assert.deepEqual(await session.close(), { clean: true });
  assert.deepEqual(await session.close(), { clean: true });
  await assert.rejects(read(session), { code: 'PLUGIN_EXITED' });

  await assert.rejects(startPlugin(await faulty(t, 'version')),
    (error) => coded(error) && error.code === 'PLUGIN_VERSION' && /speaks protocol 2\. This sbx speaks protocol 1/.test(error.message));
  await assert.rejects(startPlugin(await faulty(t, 'renamed')), { code: 'PLUGIN_RESPONSE' });
  await assert.rejects(startPlugin(await faulty(t, 'silent'), { limits: { startMs: 300 } }), { code: 'PLUGIN_TIMEOUT' });
  await assert.rejects(pluginProvider(await faulty(t, 'methods')).open(), { code: 'PLUGIN_PROTOCOL' });

  const lingering = await startPlugin(await faulty(t, 'linger'), { limits: { shutdownMs: 300 } });
  assert.deepEqual(await lingering.close(), { clean: false });
  const stopped = new AbortController();
  const cancelled = await startPlugin(await faulty(t, 'hang'), { signal: stopped.signal });
  const pendingRead = assert.rejects(read(cancelled), { code: 'PLUGIN_ABORTED' });
  stopped.abort();
  await pendingRead;
  await cancelled.close();
  await assert.rejects(startPlugin(await faulty(t, 'ok'), { signal: stopped.signal }), { name: 'AbortError' });
});

void test('malformed, unexpected and oversize output and an early exit each fail with their own code', async (t) => {
  const cases: [string, string, RegExp, HostOptions['limits']?][] = [
    ['garbage', 'PLUGIN_PROTOCOL', /not JSON/],
    ['request', 'PLUGIN_PROTOCOL', /not a JSON-RPC 2\.0 response/],
    ['stranger', 'PLUGIN_PROTOCOL', /did not make/],
    ['schema', 'PLUGIN_RESPONSE', /does not match its schema/],
    ['oversize', 'PLUGIN_LIMIT', /message larger than 4096 bytes/, { messageBytes: 4096 }],
    ['oversize', 'PLUGIN_LIMIT', /wrote more than 8192 bytes/, { outputBytes: 8192 }],
    ['exit', 'PLUGIN_EXITED', /exited before the core closed it/],
  ];
  for (const [mode, code, message, limits] of cases) {
    const session = await startPlugin(await faulty(t, mode), limits ? { limits } : {});
    await assert.rejects(read(session), (error) => coded(error) && error.code === code && message.test(error.message) && error.plugin === 'faulty-reader',
      `${mode} ${code}`);
    if (mode === 'exit') await assert.rejects(read(session), { code, exitCode: 3 });
    await session.close();
  }
  assert.ok(pluginLimits.messageBytes <= pluginLimits.outputBytes && Object.isFrozen(pluginLimits));
});

void test('a plug-in that hangs fails with PLUGIN_TIMEOUT and its whole process group is killed', async (t) => {
  const session = await startPlugin(await faulty(t, 'hang'), { limits: { callMs: 500 } });
  const started = performance.now();
  await assert.rejects(read(session), (error) => coded(error) && error.code === 'PLUGIN_TIMEOUT' && /did not answer read within 500 ms/.test(error.message));
  assert.ok(performance.now() - started < 5_000);
  const { pids, cwd } = hanging(JSON.parse(session.stderr()));
  assert.equal(pids.length, 2);
  // Cleanup still runs after the failure, and later calls report the same failure.
  await session.close();
  await assert.rejects(read(session), { code: 'PLUGIN_TIMEOUT' });
  for (let turn = 0; turn < 50 && pids.some(alive); turn += 1) await delay(100);
  assert.deepEqual(pids.filter(alive), []);
  await assert.rejects(readdir(cwd), { code: 'ENOENT' });
});

void test('stderr is kept to a bound and the plug-in sees a clean environment and an empty directory', async (t) => {
  const flood = await startPlugin(await faulty(t, 'flood'));
  assert.equal((await read(flood)).workloads.length, 1);
  // stderr arrives on its own stream, so it can trail the reply on stdout.
  const settled = async (session: PluginSession, done: (text: string) => boolean) => {
    for (let tries = 0; tries < 200 && !done(session.stderr()); tries += 1) await delay(10);
    return session.stderr();
  };
  assert.equal((await settled(flood, (text) => text.length >= pluginLimits.stderrBytes)).length, pluginLimits.stderrBytes);
  await flood.close();

  process.env['SBX_TEST_SECRET'] = 'planted-secret-marker';
  t.after(() => delete process.env['SBX_TEST_SECRET']);
  const plugin = await faulty(t, 'env');
  const session = await startPlugin(plugin);
  await read(session);
  const text = await settled(session, (seen) => seen.trimEnd().endsWith('}'));
  await session.close();
  const { env, cwd, entries } = environment(JSON.parse(text));
  assert.ok(!text.includes('planted-secret-marker'));
  for (const name of Object.keys(env)) assert.match(name, /^(?:PATH|HOME|TMPDIR|LANG|__CF_USER_TEXT_ENCODING)$/, name);
  assert.equal(env.PATH, '/usr/bin:/bin');
  assert.equal(env.HOME, env.TMPDIR);
  assert.equal(await realpath(env.HOME).catch(() => null), null);
  assert.deepEqual(entries, []);
  for (const place of [project, plugin.directory, process.cwd()]) assert.notEqual(cwd, place);
});

void test('add refuses links, special files, oversize trees and manifests that reach outside the plug-in', async (t) => {
  const { root, store } = await sandbox(t);
  const copy = async (name: string, change: Change) => {
    const directory = join(root, name);
    await cp(procfile, directory, { recursive: true });
    await change(directory);
    return directory;
  };
  const manifest = (fields: object) => (directory: string) => writeFile(join(directory, 'sbx-plugin.yaml'), JSON.stringify({
    apiVersion: 'sbx.plugin/v1alpha1', name: 'procfile-reader', kind: 'reader', version: '0.1.0', command: ['node', 'main.mts'],
    reads: ['Procfile'], ...fields,
  }));
  const refused: [string, Change, string][] = [
    ['link', (directory) => symlink('/etc/hosts', join(directory, 'hosts')), 'PLUGIN_INVALID'],
    ['inner-link', (directory) => symlink('main.mts', join(directory, 'alias.js')), 'PLUGIN_INVALID'],
    ['fifo', (directory) => assert.equal(spawnSync('mkfifo', [join(directory, 'pipe')]).status, 0), 'PLUGIN_INVALID'],
    ['large', async (directory) => {
      await writeFile(join(directory, 'blob'), '');
      await truncate(join(directory, 'blob'), 16 * 1024 * 1024 + 1);
    }, 'PLUGIN_INVALID'],
    ['many', async (directory) => {
      for (let index = 0; index < 512; index += 1) await writeFile(join(directory, `file-${index}`), '');
    }, 'PLUGIN_INVALID'],
    ['deep', (directory) => mkdir(join(directory, ...'abcdefghi'.split('')), { recursive: true }), 'PLUGIN_INVALID'],
    ['no-manifest', (directory) => rm(join(directory, 'sbx-plugin.yaml')), 'PLUGIN_INVALID'],
    ['unknown-field', manifest({ sandbox: false }), 'PLUGIN_INVALID'],
    ['no-reads', manifest({ reads: undefined }), 'PLUGIN_INVALID'],
    ['escape', manifest({ command: ['node', '../main.mts'] }), 'PLUGIN_INVALID'],
    ['absolute', manifest({ command: ['/bin/sh', '-c', 'true'] }), 'PLUGIN_INVALID'],
    ['path-lookup', manifest({ command: ['python3', 'main.py'] }), 'PLUGIN_INVALID'],
    ['node-flag', manifest({ command: ['node', '--eval', '0'] }), 'PLUGIN_INVALID'],
    ['env-file', manifest({ reads: ['.env'] }), 'PLUGIN_INVALID'],
    ['env-variant', manifest({ reads: ['config/.env.local'] }), 'PLUGIN_INVALID'],
    ['parent-read', manifest({ reads: ['../Procfile'] }), 'PLUGIN_INVALID'],
    ['protocol', manifest({ protocolVersion: 2 }), 'PLUGIN_VERSION'],
    ['runtime', manifest({ kind: 'runtime', reads: undefined }), 'PLUGIN_INVALID'],
    ['reader-capabilities', manifest({ capabilities: ['containers'] }), 'PLUGIN_INVALID'],
  ];
  for (const [name, change, code] of refused) {
    await assert.rejects(addPlugin(store, await copy(name, change)), { code }, name);
  }
  await assert.rejects(addPlugin(store, join(root, 'absent')), { code: 'PLUGIN_INVALID' });
  assert.deepEqual(await listPlugins(store), []);
  assert.deepEqual(await readdir(store).catch(() => []), []);

  // A program of the plug-in itself is allowed and keeps its mode.
  const native = await copy('native', async (directory) => {
    await writeFile(join(directory, 'run'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await manifest({ command: ['run', '--once'] })(directory);
  });
  const { directory } = await addPlugin(store, native);
  assert.deepEqual((await hashTree(directory)).files.map(({ name, mode }) => [name, mode]),
    [['main.mts', (await hashTree(procfile)).files[0]?.mode], ['run', 0o755], ['sbx-plugin.yaml', 0o644]]);
  assert.equal((await readManifest(directory)).command[0], 'run');
  // It answers nothing, so the start fails. A program that cannot be executed fails earlier.
  const installed = await installedPlugin(store, 'procfile-reader');
  await assert.rejects(startPlugin(installed), { code: 'PLUGIN_EXITED', exitCode: 0 });
  await chmod(join(native, 'run'), 0o644);
  await rm(join(store, 'procfile-reader.json'));
  await rm(directory, { recursive: true });
  await assert.rejects(startPlugin(await addPlugin(store, native)), { code: 'PLUGIN_START' });
});

void test('the directory hash covers every path, mode and byte, and a changed plug-in does not start', async (t) => {
  const { root, store } = await sandbox(t);
  const { sha256 } = await hashTree(procfile);
  assert.match(sha256, /^[0-9a-f]{64}$/);
  const changes: Change[] = [
    (directory) => appendFile(join(directory, 'main.mts'), ' '),
    (directory) => appendFile(join(directory, 'sbx-plugin.yaml'), '#'),
    (directory) => chmod(join(directory, 'main.mts'), 0o755),
    (directory) => rename(join(directory, 'main.mts'), join(directory, 'main.mjs')),
    (directory) => writeFile(join(directory, 'extra'), ''),
    (directory) => mkdir(join(directory, 'empty')),
  ];
  const seen = new Set([sha256]);
  for (const [index, change] of changes.entries()) {
    const directory = join(root, `copy-${index}`);
    await cp(procfile, directory, { recursive: true });
    assert.equal((await hashTree(directory)).sha256, sha256);
    await change(directory);
    seen.add((await hashTree(directory)).sha256);
  }
  assert.equal(seen.size, changes.length + 1);

  const plugin = await addPlugin(store, procfile);
  await (await startPlugin(plugin)).close();
  await writeFile(join(plugin.directory, 'notes.txt'), 'one more file');
  await assert.rejects(startPlugin(plugin), { code: 'PLUGIN_CHANGED', plugin: 'procfile-reader' });
  const report = await testPlugin(store, 'procfile-reader');
  assert.deepEqual(report.checks.map(({ id, status, code }) => [id, status, code]), [['initialize', 'failed', 'PLUGIN_CHANGED']]);
  assert.equal((await cli('plugin', 'test', 'procfile-reader', '--plugin-store', store)).exitCode, 1);
  await rm(join(plugin.directory, 'notes.txt'));
  await (await startPlugin(plugin)).close();
  // The record is the pin. A record that names another hash does not vouch for the files.
  await assert.rejects(startPlugin({ ...plugin, sha256: '0'.repeat(64) }), { code: 'PLUGIN_CHANGED' });
  await assert.rejects(startPlugin({ ...plugin, version: '9.9.9' }), { code: 'PLUGIN_CHANGED' });
  await writeFile(join(store, 'procfile-reader.json'), '{}');
  await assert.rejects(installedPlugin(store, 'procfile-reader'), { code: 'PLUGIN_STORE' });
});

void test('repeatable refusal of empty files skips row checks and earns a conformance receipt', async t => {
  const plugin = await faulty(t, 'refuse', install);
  assert.equal(await conformancePassed(plugin.store, plugin), false);
  const report = await testPlugin(plugin.store, plugin.name);
  assert.equal(report.selectable, true);
  assert.deepEqual(report.checks.map(({ id }) => id), ['initialize', 'unknown-method', 'read-repeatable', 'shutdown']);
  assert.ok(report.skipped.some(reason => reason.includes('reader refuses empty files')));
  assert.equal(await conformancePassed(plugin.store, plugin), true);
});

void test('reader protocol, repeatability and row failures prevent a conformance receipt', async t => {
  for (const [mode, id, code] of [
    ['accept-unknown', 'unknown-method', 'PLUGIN_PROTOCOL'],
    ['changing', 'read-repeatable', 'PLUGIN_RESPONSE'],
    ['outside', 'conformance/rows', 'PLUGIN_RESPONSE'],
  ] as const) {
    const plugin = await faulty(t, mode, install);
    const report = await testPlugin(plugin.store, plugin.name);
    assert.deepEqual(report.checks.filter(check => check.status === 'failed').map(check => [check.id, check.code]),
      [[id, code]], mode);
    assert.equal(report.selectable, false, mode);
    assert.equal(await conformancePassed(plugin.store, plugin), false, mode);
  }
});

void test('plugin test reports each failed check and leaves a named seam for conformance suites', async (t) => {
  const plugin = await faulty(t, 'garbage');
  const report = await testPlugin(plugin.store, 'faulty-reader');
  assert.deepEqual(report.checks.map(({ id, status, code }) => [id, status, code]), [
    ['initialize', 'passed', undefined], ['unknown-method', 'passed', undefined], ['read-repeatable', 'failed', 'PLUGIN_PROTOCOL'],
  ]);
  assert.equal(report.conformance, 'ran');
  assert.equal(report.selectable, false);
  const lingering = await testPlugin((await faulty(t, 'linger')).store, 'faulty-reader', { limits: { shutdownMs: 300 } });
  assert.deepEqual(lingering.checks.at(-1)?.code, 'PLUGIN_TIMEOUT');

  const working = await faulty(t, 'ok');
  conformanceSuites.set('reader', async (session, installed) => {
    assert.equal(installed.name, 'faulty-reader');
    function reader(value: object): value is Session<'reader'> {
      return 'read' in value && typeof value.read === 'function';
    }
    assert.ok(reader(session));
    return [{ id: 'conformance/rows', status: (await session.read({ files: { Procfile: '' } })).workloads.length ? 'passed' : 'failed' }];
  });
  t.after(() => conformanceSuites.delete('reader'));
  const suite = await testPlugin(working.store, 'faulty-reader');
  assert.equal(suite.conformance, 'ran');
  assert.deepEqual(suite.checks.at(-1), { id: 'conformance/rows', status: 'passed' });
  assert.ok(suite.checks.every(({ status }) => status === 'passed'));
});

async function enrolled(t: TestContext) {
  const { root, tree, store } = await sandbox(t);
  const grantStore = join(root, 'grants');
  await mkdir(grantStore, { mode: 0o700 });
  const source = join(root, 'procfile-reader');
  await cp(procfile, source, { recursive: true });
  await addPlugin(store, source);
  await writeFile(join(tree, 'Procfile'), 'web: node server.js\n');
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({ ...overlay, services: { web: { run: 'exclude', reason: 'not needed here' } } }));
  return { root, tree, store, source, authority: { grantStore, launcher: bin, pluginStore: store } };
}

void test('a plan that uses a reader plug-in shows it in the review and pins its hash in the grant', async (t) => {
  const { root, tree, store, source, authority } = await enrolled(t);
  const { sha256 } = await hashTree(source);
  const review = reviewData(await reviewTrust({ tree }, authority));
  assert.deepEqual(review.capabilities.filter(({ kind }) => kind === 'plugin'), [{
    kind: 'plugin', id: 'procfile-reader', scope: { kind: 'reader', version: '0.1.0', sha256, reads: ['Procfile'] },
  }]);
  await assert.rejects(checkTrust({ tree }, authority), { code: 'TRUST_NOT_ENROLLED' });
  const { grantId } = enrollment(await enrollTrust({ tree }, authority, review.reviewId));
  assert.equal(grantId, review.reviewId);
  const checked = approval(await checkTrust({ tree }, authority));
  assert.equal(checked.approved, true);
  assert.equal(checked.capabilities.find(({ kind }) => kind === 'plugin')?.scope?.sha256, sha256);

  // Any changed byte in the installed directory stops the plug-in before it starts.
  const installed = join(store, 'procfile-reader', 'main.mts');
  const original = await readFile(installed, 'utf8');
  await writeFile(installed, original + '\n');
  await assert.rejects(checkTrust({ tree }, authority), { code: 'PLUGIN_CHANGED' });
  await writeFile(installed, original);
  assert.equal(approval(await checkTrust({ tree }, authority)).grantId, grantId);

  // A changed plug-in that is properly installed again is outside the grant. It is not started
  // until a new review is enrolled, so its marker file never appears during the check.
  const marker = join(root, 'changed-plugin-ran');
  await writeFile(join(source, 'main.mts'),
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, '');\n` + original);
  const cliArgs = ['--plugin-store', store];
  await cli('plugin', 'remove', 'procfile-reader', ...cliArgs);
  await assert.rejects(checkTrust({ tree }, authority), { code: 'PLUGIN_NOT_INSTALLED' });
  assert.equal((await cli('plugin', 'add', source, ...cliArgs)).exitCode, 0);
  await assert.rejects(checkTrust({ tree }, authority), { code: 'TRUST_PLUGIN', plugin: 'procfile-reader' });
  await assert.rejects(readdir(marker), { code: 'ENOENT' });
  const denied = spawnSync(process.execPath, [bin, 'trust', 'check', '--tree', tree, '--grant-store', authority.grantStore, ...cliArgs],
    { cwd: root, encoding: 'utf8', timeout: 60_000 });
  assert.equal(denied.status, 2, denied.stderr);
  assert.equal(failure(JSON.parse(denied.stderr)).error?.code, 'TRUST_PLUGIN');
  await assert.rejects(readdir(marker), { code: 'ENOENT' });

  // The changed plug-in must pass its port's tests again before a new review can use it.
  await assert.rejects(reviewTrust({ tree }, authority), { code: 'PLUGIN_UNTESTED', plugin: 'procfile-reader' });
  assert.equal((await cli('plugin', 'test', 'procfile-reader', ...cliArgs)).exitCode, 0);
  const second = reviewData(await reviewTrust({ tree }, authority));
  assert.notEqual(second.reviewId, review.reviewId);
  await assert.rejects(enrollTrust({ tree }, authority, review.reviewId), { code: 'TRUST_REVIEW_CHANGED' });
  await enrollTrust({ tree }, authority, second.reviewId);
  assert.equal(approval(await checkTrust({ tree }, authority)).grantId, second.reviewId);

  // The trust commands refuse a plug-in store inside the checkout family.
  const smuggled = join(tree, 'plugins');
  await addPlugin(smuggled, source);
  await assert.rejects(reviewTrust({ tree }, { ...authority, pluginStore: smuggled }), { code: 'PLUGIN_STORE' });
});

void test('a plan without a plug-in keeps the same grant whether or not plug-ins are installed', async (t) => {
  const { root, tree, store } = await sandbox(t);
  const grantStore = join(root, 'grants');
  await mkdir(grantStore, { mode: 0o700 });
  await writeFile(join(tree, 'compose.yaml'), 'services:\n  cache:\n    image: redis:7\n');
  const authority = { grantStore, launcher: bin };
  const plain = reviewData(await reviewTrust({ tree }, authority));
  assert.ok(plain.capabilities.every(({ kind }) => kind !== 'plugin'));
  await addPlugin(store, procfile);
  const withStore = reviewData(await reviewTrust({ tree }, { ...authority, pluginStore: store }));
  assert.deepEqual(withStore, plain);
  await enrollTrust({ tree }, authority, plain.reviewId);
  assert.equal(approval(await checkTrust({ tree }, { ...authority, pluginStore: store })).grantId, plain.reviewId);
  assert.equal(approval(await checkTrust({ tree }, authority)).grantId, plain.reviewId);
});
