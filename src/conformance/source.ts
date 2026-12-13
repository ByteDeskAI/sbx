import type { Context } from './harness.ts';
type Files = Readonly<Record<string, string>>;
interface Tree { name: string; files?: Files; outside?: Files; links?: Files }
interface Row { id: string; location?: object }
interface Rows { workloads: readonly Row[]; storage: readonly Row[] }
interface Inventory extends Rows { source: { kind: string; path: string } }
interface Reader { type: string; read(root: string, request: unknown): Promise<Inventory> }
interface Case extends Tree { request?: unknown; code?: string }
interface Valid extends Case { files: Files; tripwires?: string[]; check?(inventory: Inventory): void }
interface Options {
  module: string;
  load(module: object): Reader;
  valid: Valid[];
  malformed?: Case[];
  escapes?: Case[];
  skip?: boolean | string;
}
import type { Harness, Suite } from './harness.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DiscoveryError } from '../errors.ts';
import { declare } from './harness.ts';

const project = fileURLToPath(new URL('../../', import.meta.url));
const marker = 'INVENTED_TOKEN=untouched\n';

// Builds one case: its tree, files beside the tree, and links from the tree to those files.
async function plant(t: Context, { files = {}, outside = {}, links = {} }: Tree) {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), 'sbx-source-conformance-')));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, 'tree');
  const write = async (base: string, entries: Files) => {
    for (const [name, text] of Object.entries(entries)) {
      await mkdir(dirname(join(base, name)), { recursive: true });
      await writeFile(join(base, name), text);
    }
  };
  await mkdir(root);
  await write(root, files);
  await write(sandbox, outside);
  for (const [name, target] of Object.entries(links)) await symlink(join(sandbox, target), join(root, name));
  return { sandbox, root };
}

function inside(file: unknown): file is string {
  return typeof file === 'string' && file.length > 0 && !isAbsolute(file) && !normalize(file).split(/[\\/]/).includes('..');
}

function locations(value: unknown, found: unknown[] = []): unknown[] {
  if (!value || typeof value !== 'object') return found;
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'location') found.push(entry);
    locations(entry, found);
  }
  return found;
}

/** Row IDs are text and distinct, and the rows are plain data. */
export function checkRows(result: Rows): void {
  for (const rows of [result.workloads, result.storage]) {
    const ids = rows.map(({ id }) => id);
    assert.ok(ids.every((id) => typeof id === 'string' && id.length > 0));
    assert.equal(new Set(ids).size, ids.length, 'row IDs are distinct');
  }
  // Rows are plain data: a JSON copy holds the same rows.
  assert.deepEqual(JSON.parse(JSON.stringify(result)), structuredClone(result));
}

/** Every row names a file the reader was given, and a line and a column inside it. */
export function checkLocations(result: Rows, files: Files): void {
  for (const row of [...result.workloads, ...result.storage]) assert.ok(row.location, `${row.id} has a location`);
  for (const location of locations(result)) {
    assert.ok(location && typeof location === 'object' && 'file' in location &&
      'line' in location && typeof location.line === 'number' && 'column' in location && typeof location.column === 'number');
    assert.ok(inside(location.file) && Object.hasOwn(files, location.file), JSON.stringify(location));
    const text = files[location.file];
    assert.ok(text !== undefined);
    const lines = text.split('\n').length;
    assert.ok(Number.isInteger(location.line) && location.line >= 1 && location.line <= lines, JSON.stringify(location));
    assert.ok(Number.isInteger(location.column) && location.column >= 1, JSON.stringify(location));
  }
}

/**
 * Declares the source reader port's conformance tests for one reader.
 *
 * @param {string} name Shown in test names.
 * @param {object} options
 * @param {string} options.module URL of the module that holds the reader.
 * @param {(module: object) => object} options.load Picks the reader from that module. It runs again
 *   in a restricted child process, so it must use nothing outside its own arguments.
 * @param {object[]} options.valid Trees the reader accepts: `{ name, files, request, tripwires, check }`.
 *   `tripwires` are paths the source mentions and the reader must never open.
 * @param {object[]} [options.malformed] Input it refuses: `{ name, files, request, code }`.
 * @param {object[]} [options.escapes] Paths that leave the tree: `{ name, files, outside, links, request, code }`.
 */
export const sourceChecks = (name: string, options: Options): Suite => declare((api) => sourceSuite(api, name, options));

function sourceSuite({ describe, it }: Harness, name: string, { module, load, valid, malformed = [], escapes = [], skip = false }: Options) {
  describe(`source reader conformance: ${name}`, { skip }, () => {
    const reader = async () => {
      const namespace: unknown = await import(module);
      assert.ok(namespace && typeof namespace === 'object');
      return load(namespace);
    };
    const refused = (wanted: string | undefined, located = false) => (error: unknown) => {
      assert.ok(error instanceof DiscoveryError, `expected a DiscoveryError, got ${error instanceof Error ? error.stack : String(error)}`);
      assert.ok(typeof error.code === 'string');
      assert.match(error.code, /^[A-Z][A-Z0-9_]+$/);
      if (wanted) assert.equal(error.code, wanted);
      if (located && error.location) assert.ok(inside(error.location.file), 'the error names a file inside the tree');
      return true;
    };

    it('returns the neutral inventory shape', async (t) => {
      const { type, read } = await reader();
      assert.match(type, /^[a-z][a-z0-9-]{0,31}$/);
      assert.ok(valid.length > 0, 'give at least one valid tree');
      for (const item of valid) {
        const { root } = await plant(t, item);
        const result = await read(root, item.request);
        assert.deepEqual(Object.keys(result).sort(), ['source', 'storage', 'workloads'], item.name);
        assert.equal(result.source.kind, type);
        assert.ok(inside(result.source.path), 'the source path is relative to the tree');
        assert.ok(Array.isArray(result.workloads) && Array.isArray(result.storage));
        checkRows(result);
        item.check?.(result);
      }
    });

    it('reports a file and a line for every row', async (t) => {
      const { read } = await reader();
      for (const item of valid) {
        const { root } = await plant(t, item);
        const result = await read(root, item.request);
        checkLocations(result, item.files);
      }
    });

    it('gives the same rows for the same bytes, wherever the tree is', async (t) => {
      const { read } = await reader();
      for (const item of valid) {
        const [first, second] = [await plant(t, item), await plant(t, item)];
        const result = await read(first.root, item.request);
        assert.deepEqual(await read(first.root, item.request), result);
        assert.deepEqual(await read(second.root, item.request), result);
        assert.ok(!JSON.stringify(result).includes(first.sandbox), 'no absolute path reaches the inventory');
      }
    });

    it('reads statically: no process, no network, no file outside the tree', async (t) => {
      const { read } = await reader();
      const cases = [];
      for (const item of valid) {
        const planted = await plant(t, { ...item, outside: { 'tripwire.txt': marker } });
        const wires = ['.env', ...(item.tripwires ?? [])];
        for (const wire of wires) await symlink(join(planted.sandbox, 'tripwire.txt'), join(planted.root, wire));
        cases.push({ ...planted, request: item.request, wires });
      }
      assert.ok(cases[0]);
      const { sandbox } = cases[0];
      const forbidden = cases.flatMap(({ sandbox, root, wires }) =>
        [join(sandbox, 'tripwire.txt'), ...wires.map((wire) => join(root, wire))]);
      const guard = join(sandbox, 'guard.mjs');
      await writeFile(guard, `import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const touched = globalThis.sbxTripwires = [];
const deny = (name) => function () { touched.push(name); throw new Error('Tripwire touched: ' + name); };
const forbidden = new Set(${JSON.stringify(forbidden)});
for (const owner of [fs, fs.promises]) {
  for (const method of ['open', 'openSync', 'readFile', 'readFileSync', 'realpath', 'realpathSync', 'lstat', 'lstatSync',
    'stat', 'statSync', 'access', 'accessSync', 'readlink', 'readlinkSync']) {
    const original = owner[method];
    if (!original) continue;
    owner[method] = function (path, ...args) {
      if (forbidden.has(String(path))) deny('file ' + path)();
      return original.call(this, path, ...args);
    };
  }
}
net.Socket.prototype.connect = deny('net.connect');
net.Server.prototype.listen = deny('net.listen');
tls.connect = deny('tls.connect');
dgram.createSocket = deny('dgram.createSocket');
globalThis.fetch = deny('fetch');
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) childProcess[name] = deny(name);
syncBuiltinESMExports();
`);
      const script = join(sandbox, 'read.mjs');
      await writeFile(script, `const reader = (${load})(await import(${JSON.stringify(module)}));
const results = [];
for (const { root, request } of ${JSON.stringify(cases.map(({ root, request }) => ({ root, request })))}) {
  results.push(await reader.read(root, request));
}
process.stdout.write(JSON.stringify({ results, touched: globalThis.sbxTripwires }));
`);
      // The permission model adds a second, independent refusal of child processes and outside reads.
      const allowed = [project, dirname(fileURLToPath(module)), guard, script, ...cases.map(({ root }) => root)];
      const child = spawnSync(process.execPath, [
        '--permission', ...allowed.map((path) => `--allow-fs-read=${path}`), '--import', guard, script,
      ], { cwd: sandbox, encoding: 'utf8', env: { INVENTED_TOKEN: 'ambient-tripwire' }, timeout: 30_000 });
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      const report: unknown = JSON.parse(child.stdout);
      assert.ok(report && typeof report === 'object' && 'results' in report && Array.isArray(report.results) && 'touched' in report);
      const { results, touched } = report;
      assert.deepEqual(touched, []);
      for (const [index, { root, request }] of cases.entries()) {
        assert.deepEqual(results[index], JSON.parse(JSON.stringify(await read(root, request))));
        assert.ok(!JSON.stringify(results[index]).includes('ambient-tripwire'), 'the environment is not read');
      }
      assert.equal(await readFile(join(sandbox, 'tripwire.txt'), 'utf8'), marker);
    });

    it('refuses a path that leaves the tree', { skip: !escapes.length && 'the reader takes no path' }, async (t) => {
      const { read } = await reader();
      for (const item of escapes) {
        const { root } = await plant(t, item);
        await assert.rejects(read(root, item.request), refused(item.code ?? 'PATH_OUTSIDE_TREE'), item.name);
      }
    });

    it('rejects malformed input with a coded error', { skip: !malformed.length && 'the reader parses no file' }, async (t) => {
      const { read } = await reader();
      for (const item of malformed) {
        const { root } = await plant(t, item);
        await assert.rejects(read(root, item.request), refused(item.code, true), item.name);
      }
    });
  });
}
