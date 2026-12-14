import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { manifestName, readManifest, startCommand, type PluginManifest } from '../src/plugins/manifest.ts';
import {
  addPlugin, conformancePassed, installedPlugin, listPlugins, openPluginStore, recordConformance,
  removePlugin, storeVersion, suiteVersion, type Pin,
} from '../src/plugins/store.ts';

const fixture = fileURLToPath(new URL('./fixtures/plugins/procfile-reader', import.meta.url));
const pin: Pin = { name: 'reader', version: '1.0.0', sha256: 'a'.repeat(64) };
const record = { version: storeVersion, name: pin.name, kind: 'reader', pluginVersion: pin.version, sha256: pin.sha256 };
const invalid = { code: 'PLUGIN_STORE' };
async function directory(t: TestContext): Promise<string> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-plugin-store-')));
  t.after(() => rm(base, { force: true, recursive: true }));
  return base;
}

void test('absent stores stay absent on read, and invalid requests preserve source locations', async t => {
  const base = await directory(t);
  const store = join(base, 'missing');
  const location = { file: 'sandbox.yaml', line: 7 };
  assert.deepEqual(await listPlugins(store), []);
  await assert.rejects(installedPlugin(store, pin.name, location), { code: 'PLUGIN_NOT_INSTALLED', location });
  await assert.rejects(removePlugin(store, pin.name), { code: 'PLUGIN_NOT_INSTALLED' });
  await assert.rejects(recordConformance(store, pin), invalid);
  assert.equal(await conformancePassed(store, pin), false);
  assert.equal(await openPluginStore(store), null);
  await assert.rejects(addPlugin(base, store), { code: 'PLUGIN_INVALID' });
  await assert.rejects(removePlugin(base, 'Bad'), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(installedPlugin(base, 'Bad'), { code: 'PLUGIN_NOT_INSTALLED' });
  await mkdir(store);
  await chmod(store, 0o770);
  await assert.rejects(openPluginStore(store), invalid);
  await symlink(join(base, 'loop'), join(base, 'loop'));
  await assert.rejects(openPluginStore(join(base, 'loop')), { code: 'ELOOP' });
  await assert.rejects(addPlugin(base, join(base, 'loop')), { code: 'ELOOP' });
});

void test('invalid records cannot be mistaken for valid installations or silently skipped', async t => {
  const store = await directory(t);
  const path = join(store, 'reader.json');
  for (const patch of [{ name: 'other' }, { version: 0 }, { pluginVersion: 1 }, { kind: 'other' },
    { sha256: 'a'.repeat(63) }, { source: false }]) {
    await writeFile(path, JSON.stringify({ ...record, ...patch }));
    await assert.rejects(installedPlugin(store, pin.name), invalid);
    await assert.rejects(listPlugins(store), invalid);
  }
  for (const content of ['{', 'null', ' '.repeat(65537)]) {
    await writeFile(path, content);
    await assert.rejects(listPlugins(store), invalid);
  }
  await rm(path);
  await mkdir(path);
  await assert.rejects(listPlugins(store), invalid);
  await rm(path, { recursive: true });
  const target = join(store, 'original');
  await writeFile(target, JSON.stringify(record));
  await symlink(target, path);
  await assert.rejects(listPlugins(store), invalid);
  assert.deepEqual(await removePlugin(store, pin.name), { name: pin.name });
  assert.equal(await readFile(target, 'utf8'), JSON.stringify(record));
  await writeFile(path, JSON.stringify(record));
  assert.deepEqual(await installedPlugin(store, pin.name), { ...pin, kind: 'reader', source: undefined, directory: join(store, pin.name) });
});

void test('an orphaned plugin directory blocks replacement until explicit removal', async t => {
  const store = await directory(t);
  const plugin = await addPlugin(store, fixture);
  const duplicate = { code: 'PLUGIN_EXISTS' };
  const missing = { code: 'PLUGIN_NOT_INSTALLED' };
  await assert.rejects(addPlugin(store, fixture), duplicate);
  assert.deepEqual(await listPlugins(store), [plugin]);
  await rm(join(store, plugin.name + '.json'));
  assert.deepEqual(await listPlugins(store), []);
  await assert.rejects(installedPlugin(store, plugin.name), missing);
  await assert.rejects(addPlugin(store, fixture), duplicate);
  assert.equal((await readManifest(plugin.directory)).name, plugin.name);
  assert.deepEqual(await removePlugin(store, plugin.name), { name: plugin.name });
  await assert.rejects(removePlugin(store, plugin.name), missing);
  assert.deepEqual(await addPlugin(store, fixture), plugin);
});

void test('conformance expires on each identity change and does not survive reinstallation', async t => {
  const store = await directory(t);
  const plugin = await addPlugin(store, fixture);
  await recordConformance(store, plugin);
  assert.equal(await conformancePassed(store, plugin), true);
  for (const patch of [{ name: 'Bad' }, { version: '0.2.0' }, { sha256: 'b'.repeat(64) }]) {
    assert.equal(await conformancePassed(store, { ...plugin, ...patch }), false);
  }
  const path = join(store, plugin.name + '.tested.json');
  const receipt = { version: storeVersion, name: plugin.name, sha256: plugin.sha256, pluginVersion: plugin.version, suite: suiteVersion };
  for (const patch of [{ name: 'other' }, { version: 0 }, { suite: suiteVersion + 1 }]) {
    await writeFile(path, JSON.stringify({ ...receipt, ...patch }));
    assert.equal(await conformancePassed(store, plugin), false);
  }
  await recordConformance(store, plugin);
  await removePlugin(store, plugin.name);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  const again = await addPlugin(store, fixture);
  assert.equal(again.sha256, plugin.sha256);
  assert.equal(await conformancePassed(store, again), false);
});

void test('manifest reading distinguishes missing or invalid input from unsupported protocol versions', async t => {
  const base = await directory(t);
  const path = join(base, manifestName);
  const manifest: PluginManifest = { apiVersion: 'sbx.plugin/v1alpha1', name: 'reader', version: '1.0.0',
    kind: 'reader', command: ['node', 'main.mts'], reads: ['Procfile'] };
  const refused = { code: 'PLUGIN_INVALID' };
  await assert.rejects(readManifest(base), refused);
  await writeFile(path, JSON.stringify({ ...manifest, protocolVersion: 2 }));
  await assert.rejects(readManifest(base), { code: 'PLUGIN_VERSION' });
  await writeFile(path, JSON.stringify({ ...manifest, reads: ['src/.env.local'] }));
  await assert.rejects(readManifest(base), refused);
  assert.throws(() => startCommand(base, { ...manifest, command: ['node'] }, []), refused);
  assert.deepEqual(startCommand(base, { ...manifest, command: ['reader', 'run'] }, ['reader']), [join(base, 'reader'), 'run']);
});
