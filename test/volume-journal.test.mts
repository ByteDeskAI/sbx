import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openRunStore } from '../src/run/store.js';
import { volumeKey, type VolumeRecord } from '../src/run/volume-registry.ts';

await test('volume files keep private v1 records and refuse corrupt or cross-store state', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sbx-journal-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, 'runs');
  await mkdir(path, { mode: 0o700 });
  const empty = await openRunStore(path);
  assert.deepEqual(await empty.volumeKeys(), []);
  await assert.rejects(empty.withVolume('0'.repeat(64), (journal) => journal.read()), { code: 'RUN_STORE' });

  const store = await openRunStore(path, { initialize: true });
  const id: unknown = store.id;
  assert.ok(typeof id === 'string');
  const record: VolumeRecord = {
    version: 1, store: id, id: randomUUID(), generation: randomUUID(), tree: '/project',
    source: 'data', engine: 'docker:fixture', profile: null, stamp: null, lease: null,
  };
  const key = volumeKey(record);
  const file = join(path, 'volume-' + key + '.json');
  const read = (key: string): Promise<VolumeRecord | null> => store.withVolume(key, (journal) => journal.read());
  assert.equal(await read(key), null);
  assert.deepEqual(await store.volumeKeys(), []);
  await store.withVolume(key, (journal) => journal.save(record));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(file + '.lock')).mode & 0o777, 0o600);
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(record, null, 2) + '\n');
  assert.deepEqual(await store.volumeKeys(), [key]);

  const foreign = { ...record, store: randomUUID() };
  const otherKey = volumeKey(foreign);
  await assert.rejects(store.withVolume(otherKey, (journal) => journal.save(foreign)), { code: 'RUN_RECORD_INVALID' });
  await writeFile(join(path, 'volume-' + otherKey + '.json'), JSON.stringify(foreign), { mode: 0o600 });
  await assert.rejects(read(otherKey), { code: 'RUN_RECORD_INVALID' });
  await writeFile(file, '{');
  await assert.rejects(read(key), { code: 'RUN_RECORD_INVALID' });
  await writeFile(file, JSON.stringify({ ...record, source: 'other' }));
  await assert.rejects(read(key), { code: 'VOLUME_MISMATCH' });
});
