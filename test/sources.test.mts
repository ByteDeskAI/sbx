import { DiscoveryError } from '../src/errors.ts';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readSource, sourceReaders } from '../src/sources/index.ts';

const source = (path: string) => readFile(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

void test('source readers are chosen by kind, and their output shape is checked', async (t) => {
  assert.deepEqual(sourceReaders.types(), ['compose', 'overlay']);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-source-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'compose.yaml'), 'services:\n  cache:\n    image: redis:7\n');
  const compose = await readSource(root, { kind: 'compose' });
  assert.equal(compose.source.kind, 'compose');
  assert.deepEqual(compose.workloads.map(({ id, image }) => [id, image]), [['cache', 'redis:7']]);
  assert.equal((await readSource(root)).source.kind, 'compose');
  const overlay = await readSource(root, { kind: 'overlay', configFile: 'sandbox.yaml' });
  assert.deepEqual(overlay, { source: { kind: 'overlay', path: 'sandbox.yaml' }, workloads: [], storage: [] });
  await assert.rejects(readSource(root, { kind: 'procfile' }),
    (error: unknown) => error instanceof DiscoveryError && error.code === 'PROVIDER_UNKNOWN' && /Known: compose, overlay/.test(error.message));
});

void test('a reader that returns another shape is refused', async () => {
  Reflect.apply(sourceReaders.register, sourceReaders, [{ type: 'broken-test', read: async () => ({ source: { kind: 'compose' }, workloads: [] }) }]);
  await assert.rejects(readSource('/nonexistent', { kind: 'broken-test' }), { code: 'SOURCE_RESPONSE' });
});

void test('the planner and the inventory name no source format', async () => {
  for (const path of ['../src/plan/workloads.ts', '../src/inventory.ts']) {
    assert.doesNotMatch(await source(path), /compose\/reader/, path);
  }
});

void test('a reader override is confined to the selected inventory operation', async () => {
  const readers = sourceReaders.snapshot([{
    type: 'compose',
    read: async () => ({ source: { kind: 'compose', path: 'fixture.yaml' }, workloads: [], storage: [] }),
  }]);
  const fixture = await readSource('/nonexistent', {}, { readers });
  assert.equal(fixture.source.kind, 'compose');
  assert.equal(fixture.source.path, 'fixture.yaml');
  assert.notEqual(sourceReaders.get('compose'), readers.get('compose'));
});
