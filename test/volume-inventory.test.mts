import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openRunStore } from '../src/run/store.js';
import { volumeKey, type VolumeRecord } from '../src/run/volume-registry.ts';
import { manageVolumes, type VolumeOptions } from '../src/run/volumes.ts';

await test('inventory reads only the selected tree and profile without a runtime or manifest', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sbx-inventory-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const tree = join(home, 'project');
  const other = join(home, 'other');
  const path = join(home, 'runs');
  for (const dir of [tree, other, path]) await mkdir(dir, { mode: 0o700 });
  const store = await openRunStore(path, { initialize: true });
  const id: unknown = store.id;
  assert.ok(typeof id === 'string');
  const pending: VolumeRecord = {
    version: 1, store: id, tree, profile: 'dev', source: 'data', engine: 'offline',
    id: randomUUID(), generation: randomUUID(), stamp: null, lease: null,
  };
  for (const entry of [pending, { ...pending, id: randomUUID(), profile: 'qa' }, { ...pending, id: randomUUID(), tree: other }]) {
    await store.withVolume(volumeKey(entry), (journal) => journal.save(entry));
  }
  const values: VolumeOptions = { tree, 'run-store': path, profile: 'dev' };
  assert.deepEqual(await manageVolumes({ values, positionals: ['ls'] }), {
    version: 1, volumes: [{ id: pending.id, source: 'data', profile: 'dev', lease: null, state: 'pending' }],
  });
  assert.deepEqual(await store.withVolume(volumeKey(pending), (journal) => journal.read()), pending);
});
