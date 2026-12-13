import type { VolumeIdentity, VolumeBackend } from '../src/run/volume-registry.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openRunStore } from '../src/run/store.js';
import { acquireVolume, releaseVolume, volumeKey } from '../src/run/volume-registry.ts';

void test('volume leases survive reopening, never enter run GC and cannot be stolen', async (t) => {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'sbx-registry-')));
  t.after(() => rm(path, { force: true, recursive: true }));
  const store = await openRunStore(path, { initialize: true });
  const storeId: unknown = store.id;
  assert.ok(typeof storeId === 'string');
  const scope = { store: storeId, tree: '/example', engine: 'local', profile: null, source: 'state' };
  const key = volumeKey(scope);
  const owner = randomUUID();
  const other = randomUUID();
  /** @type {import('../src/run/volume-registry.ts').VolumeIdentity | null} */
  let live: VolumeIdentity | null = null;
  let creates = 0;
  /** @type {import('../src/run/volume-registry.ts').VolumeBackend} */
  const backend: VolumeBackend = {
    async create({ name, marks }) {
      creates++;
      live = { id: name, labels: marks, stamp: 'created' };
      return { id: name, stamp: 'created' };
    },
    async inspect() { return live; },
  };
  const first = await store.withVolume(key, (journal) => acquireVolume(journal, scope, owner, backend));
  const reopened = await openRunStore(path);
  assert.deepEqual(await reopened.ids(), []);
  assert.deepEqual(await reopened.volumeKeys(), [key]);
  for (const change of [{ profile: 'dev' }, { engine: 'other' }, { tree: '/elsewhere' }, { store: randomUUID() }]) {
    assert.notEqual(volumeKey({ ...scope, ...change }), key);
  }
  await reopened.withVolume(key, async (journal) => {
    await releaseVolume(journal, other);
    await assert.rejects(acquireVolume(journal, scope, other, backend), { code: 'VOLUME_BUSY' });
    await releaseVolume(journal, owner);
    const next = await acquireVolume(journal, scope, other, backend);
    assert.equal(next.id, first.id);
    await releaseVolume(journal, other);
    assert.ok(live);
    for (const bad of [null, { ...live, stamp: 'replaced' }, { ...live, labels: {} }]) {
      await assert.rejects(acquireVolume(journal, scope, owner, { ...backend, inspect: async () => bad }),
        { code: 'VOLUME_MISMATCH' });
    }
    await assert.rejects(store.withVolume(key, async () => assert.fail('overlapping mutation')), { code: 'RUN_BUSY' });
  });
  assert.equal(creates, 1);
  const fresh = { ...scope, profile: 'fresh' };
  await store.withVolume(volumeKey(fresh), async (journal) => {
    await assert.rejects(acquireVolume(journal, fresh, owner, {
      ...backend, async create(intent) { await backend.create(intent); throw new Error('lost reply'); },
    }), /lost reply/);
    assert.equal((await journal.read())?.stamp, null);
    const recovered = await acquireVolume(journal, fresh, other, backend);
    assert.equal(recovered.stamp, 'created');
    assert.equal(creates, 2);
  });
});
