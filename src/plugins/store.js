import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readText } from '../files.js';
import { defaultPluginStore } from '../stores.js';
import { fail } from './errors.ts';
import { readManifest, startCommand } from './manifest.ts';
import { ports } from './protocol.ts';
import { copyTree, hashTree } from './tree.ts';

export const storeVersion = 1;
const namePattern = /^[a-z][a-z0-9-]{0,31}$/;
const recordPath = (store, name) => join(store, `${name}.json`);
// The dot keeps this file out of the listing: a plug-in name has none.
const passPath = (store, name) => join(store, `${name}.tested.json`);
/** Raised when a port's conformance checks change, so that every plug-in is tested again. */
export const suiteVersion = 1;
const absent = (error) => ['ENOENT', 'ENOTDIR'].includes(error.code);
const exists = (path) => lstat(path).then(() => true, (error) => {
  if (absent(error)) return false;
  throw error;
});

// The store is `<store>/<name>/`, a private copy of the plug-in, next to `<store>/<name>.json`,
// its install record. The record sits outside the directory so that the hash covers every file in
// it. Returns the canonical store path, or null when the store does not exist yet.
export async function openPluginStore(path = defaultPluginStore(), { create = false } = {}) {
  const requested = resolve(path);
  if (create) await mkdir(requested, { recursive: true, mode: 0o700 });
  let store;
  let info;
  try {
    store = await realpath(requested);
    info = await stat(store);
  } catch (error) {
    if (!absent(error)) throw error;
    return null;
  }
  // Whoever can write here chooses code that sbx starts.
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) {
    fail('PLUGIN_STORE', 'The plug-in store must be a directory that only the operator can write.');
  }
  return store;
}

function checkName(name) {
  if (!namePattern.test(name ?? '')) fail('INVALID_ARGUMENT', 'A plug-in name has lowercase letters, digits and hyphens.');
}

async function readRecord(store, name) {
  let record;
  try {
    record = JSON.parse(await readText(recordPath(store, name), 64 * 1024));
  } catch (error) {
    if (absent(error)) return null;
    if (!(error instanceof SyntaxError) && !['ELOOP', 'FILE_LIMIT', 'INVALID_FILE'].includes(error.code)) throw error;
  }
  if (record?.version !== storeVersion || record.name !== name || !Object.hasOwn(ports, record.kind) ||
      typeof record.pluginVersion !== 'string' || !/^[0-9a-f]{64}$/.test(record.sha256 ?? '')) {
    fail('PLUGIN_STORE', `The install record of the plug-in "${name}" is invalid. Remove the plug-in and add it again.`);
  }
  return record;
}

const describe = (store, { name, kind, pluginVersion, sha256, source }) =>
  ({ name, kind, version: pluginVersion, sha256, source, directory: join(store, name) });

/** The installed plug-in a start is checked against: `{ name, kind, version, sha256, directory }`. */
export async function installedPlugin(storePath, name, location) {
  const store = await openPluginStore(storePath);
  const record = store && namePattern.test(name ?? '') ? await readRecord(store, name) : null;
  if (!record) {
    // A repo can ask for a plug-in by name. Only the machine can install one.
    fail('PLUGIN_NOT_INSTALLED', `No plug-in named "${name}" is installed on this machine. Review it, then run plugin add.`,
      { location });
  }
  return describe(store, record);
}

export async function listPlugins(storePath) {
  const store = await openPluginStore(storePath);
  const plugins = [];
  for (const entry of store ? (await readdir(store)).sort() : []) {
    const name = entry.endsWith('.json') ? entry.slice(0, -5) : '';
    if (namePattern.test(name)) plugins.push(describe(store, await readRecord(store, name)));
  }
  return plugins;
}

export async function addPlugin(storePath, directory) {
  let source;
  try {
    source = await realpath(resolve(directory));
  } catch (error) {
    if (!absent(error)) throw error;
    fail('PLUGIN_INVALID', 'The plug-in directory does not exist.');
  }
  const tree = await hashTree(source);
  const manifest = await readManifest(source);
  const { name, kind, version } = manifest;
  if (!Object.hasOwn(ports, kind)) fail('PLUGIN_UNSUPPORTED', `This sbx cannot host a ${kind} plug-in yet.`);
  startCommand(source, manifest, tree.files.map((file) => file.name));

  const store = await openPluginStore(storePath, { create: true });
  const target = join(store, name);
  if (await exists(recordPath(store, name)) || await exists(target)) {
    fail('PLUGIN_EXISTS', `A plug-in named "${name}" is already installed. Remove it first.`);
  }
  const pending = join(store, `.pending-${randomUUID()}`);
  try {
    await mkdir(pending, { mode: 0o700 });
    await copyTree(source, tree, join(pending, name));
    const copy = await hashTree(join(pending, name));
    if (copy.sha256 !== tree.sha256) fail('PLUGIN_CHANGED', 'The plug-in directory changed while it was copied.');
    const record = { version: storeVersion, name, kind, pluginVersion: version, sha256: tree.sha256, source };
    const file = await open(join(pending, 'record.json'), 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(record, null, 2) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    // The record lands last, so a plug-in is installed only when its files are in place.
    await rm(passPath(store, name), { force: true });
    await rename(join(pending, name), target);
    await rename(join(pending, 'record.json'), recordPath(store, name));
    return describe(store, record);
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
}

/**
 * Records that a plug-in passed the conformance checks of its port. The record names the directory
 * hash and the suite version, so a changed plug-in or a newer suite needs a new test.
 */
export async function recordConformance(storePath, { name, version, sha256 }) {
  const store = await openPluginStore(storePath);
  const pending = join(store, `.pending-${randomUUID()}`);
  const file = await open(pending, 'wx', 0o600);
  try {
    const record = { version: storeVersion, name, pluginVersion: version, sha256, suite: suiteVersion };
    await file.writeFile(JSON.stringify(record, null, 2) + '\n');
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(pending, passPath(store, name));
}

export async function conformancePassed(storePath, { name, version, sha256 }) {
  let record;
  try {
    record = JSON.parse(await readText(passPath(await openPluginStore(storePath), name), 64 * 1024));
  } catch {
    return false; // An absent or unreadable record is a plug-in that has not passed.
  }
  return record?.version === storeVersion && record.name === name && record.pluginVersion === version &&
    record.sha256 === sha256 && record.suite === suiteVersion;
}

export async function removePlugin(storePath, name) {
  checkName(name);
  const store = await openPluginStore(storePath);
  if (!store || !(await exists(recordPath(store, name)) || await exists(join(store, name)))) {
    fail('PLUGIN_NOT_INSTALLED', `No plug-in named "${name}" is installed on this machine.`);
  }
  // Removal goes by name inside the store only. The record goes first, so a half-removed plug-in is not listed.
  await rm(recordPath(store, name), { force: true });
  await rm(passPath(store, name), { force: true });
  await rm(join(store, name), { recursive: true, force: true });
  return { name };
}
