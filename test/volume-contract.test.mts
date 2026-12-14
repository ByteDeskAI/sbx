import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acquireVolume, releaseVolume, validateVolume, volumeIntent, volumeKey,
  type LeaseJournal, type VolumeRecord, type VolumeScope,
} from '../src/run/volume-registry.ts';

const scope: VolumeScope = {
  store: '11111111-1111-4111-8111-111111111111', tree: '/project', profile: null, engine: 'docker:fixture', source: 'data',
};
const run = '22222222-2222-4222-8222-222222222222';
const key = 'e4ddac9e20b0978e9af36963998ea726a1884953b43fcbca184de56b356a7eec';
const retained: VolumeRecord = {
  ...scope, version: 1, id: '33333333-3333-4333-8333-333333333333',
  generation: '44444444-4444-4444-8444-444444444444', stamp: 'original', lease: null,
};

await test('v1 volume records retain their digest, name and marks and reject malformed fields', () => {
  assert.equal(volumeKey(scope), key);
  assert.equal(validateVolume(key, retained), retained);
  assert.deepEqual(volumeIntent(retained), {
    name: 'workbench-run-33333333-3333-4333-8333-333333333333-44444444-4444-4444-8444-444444444444',
    marks: {
      'io.sandbox.store': scope.store, 'io.sandbox.volume': retained.id,
      'io.sandbox.generation': retained.generation, 'io.sandbox.scope': key,
    },
  });
  for (const patch of [{ version: 2 }, { id: [] }, { generation: [run] }, { lease: [run] },
    { tree: null }, { stamp: '' }, { source: ['data'] }, { engine: false }, { profile: 'other' }]) {
    assert.throws(() => validateVolume(key, { ...retained, ...patch }), { code: 'VOLUME_MISMATCH' });
  }
});

await test('leasing saves the pending identity before creation and verifies it before attachment', async () => {
  const writes: VolumeRecord[] = [];
  const journal: LeaseJournal = {
    read: async () => writes.at(-1) ?? null,
    save: async (record) => { writes.push(record); },
  };
  const attached = await acquireVolume(journal, scope, run, {
    async create(intent) {
      const [pending] = writes;
      assert.ok(pending);
      assert.deepEqual(volumeIntent(pending), intent);
      return { id: intent.name, stamp: 'original' };
    },
    async inspect(name) {
      const [pending] = writes;
      assert.ok(pending);
      assert.equal(writes.length, 1);
      return { id: name, stamp: 'original', labels: volumeIntent(pending).marks };
    },
  });
  await releaseVolume(journal, run);
  assert.deepEqual(writes, [
    { ...attached, stamp: null, lease: null }, { ...attached, stamp: 'original', lease: run },
    { ...attached, stamp: 'original', lease: null },
  ]);
});

void test('invalid leases and unconfirmed creation never authorize attachment', async () => {
  const failure = { code: 'VOLUME_MISMATCH' };
  for (const change of [{ engine: '' }, { source: 'a/b' }, { tree: 'relative' }]) {
    assert.throws(() => volumeKey({ ...scope, ...change }), failure);
  }
  const saved: VolumeRecord[] = [];
  const journal: LeaseJournal = { read: async () => null, save: async row => { saved.push(row); } };
  const backend = { create: async ({ name }: { name: string }) => ({ id: name }),
    inspect: async () => assert.fail('unconfirmed creation must stop before inspection') };
  await assert.rejects(acquireVolume(journal, scope, 'invalid', backend), failure);
  assert.equal(saved.length, 0);
  await assert.rejects(acquireVolume(journal, scope, run, backend), failure);
  await assert.rejects(acquireVolume(journal, scope, run,
    { ...backend, create: async () => ({ id: 'another', stamp: 'one' }) }), failure);
  assert.deepEqual(saved.map(row => [row.stamp, row.lease]), [[null, null], [null, null]]);
});
