import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { newIdentity } from '../src/domain/identity.ts';
import type { RunRecord } from '../src/run/journal.ts';
import { openRunStore } from '../src/run/store.ts';
import { collectRuns } from '../src/run/supervisor.ts';
import { present } from './json.mts';

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-busy-gc-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tree = join(root, 'tree');
  await mkdir(tree);
  const options = { store: join(root, 'store'), tree, clock: () => 500 };
  const store = await openRunStore(options.store, { initialize: true, create: true });
  const record: RunRecord = {
    version: 1,
    id: newIdentity('run'),
    storeId: present(store.id),
    generation: newIdentity('generation'),
    tree,
    status: 'ready',
    createdAt: 1,
    expiresAt: 500,
    managed: true,
    engine: null,
    resources: [],
    processes: [],
  };
  await store.save(record);
  return { record, store, options };
}
void test('busy GC only proposes expired managed records and never signals during a dry run', async (t) => {
  const { record, store, options } = await fixture(t);
  const { id } = record;
  await store.save({ ...record, id: newIdentity('run'), tree: join(options.tree, 'other') });
  await store.lock(
    id,
    async () => {
      assert.deepEqual((await collectRuns({ ...options, clock: () => 499 })).candidates, []);
      const preview = await collectRuns(options);
      assert.deepEqual(preview.candidates, [{ id, reason: 'expired' }]);
      assert.deepEqual(preview.results, []);
      await store.save({ ...record, managed: false });
      assert.deepEqual((await collectRuns({ ...options, apply: true })).candidates, []);
      assert.equal(await store.stopRequested(id), false);
    },
    true,
  );
});
void test('applied collection waits for a busy managed run to release its lock after the stop request', async (t) => {
  const { record, store, options } = await fixture(t);
  const { id } = record;
  const { promise, resolve } = Promise.withResolvers<void>();
  const supervisor = store.lock(
    id,
    async () => {
      resolve();
      const deadline = Date.now() + 10000;
      while (!(await store.stopRequested(id))) {
        assert.ok(Date.now() < deadline, 'missing stop request');
        await delay(25);
      }
    },
    true,
  );
  const [, report] = await Promise.all([supervisor, promise.then(() => collectRuns({ ...options, apply: true }))]);
  assert.deepEqual(report.candidates, [{ id, reason: 'expired' }]);
  assert.equal(report.results.length, 1);
  assert.deepEqual(report.results[0]?.issues, []);
  assert.equal((await store.read(id)).status, 'stopped');
});
void test('a malformed record and a failed recovery provider report independent GC issues', async (t) => {
  const { store, record, options } = await fixture(t);
  const bad = newIdentity('run');
  await writeFile(join(options.store, bad + '.json'), '{', { mode: 0o600 });
  await store.lock(record.id, () => {}, true);
  const report = await collectRuns({
    ...options,
    legacy: () => {
      throw new Error('private diagnostic');
    },
  });
  assert.deepEqual(report.results.map((r) => r.issues[0]?.code).sort(), ['RUN_FAILED', 'RUN_RECORD_INVALID']);
  assert.doesNotMatch(JSON.stringify(report), /private diagnostic/);
  assert.equal((await store.read(record.id)).status, 'ready');
});
