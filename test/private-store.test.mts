import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { newIdentity } from '../src/domain/identity.ts';
import type { RunRecord } from '../src/run/journal.ts';
import { openRunStore, selectRun, scopedTree } from '../src/run/store.ts';
async function temp(t: TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-private-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const invalid = { code: 'RUN_RECORD_INVALID' };
void test('store markers must be valid and bound to their directory before discovery', async (t) => {
  const root = await temp(t);
  const a = join(root, 'a'),
    b = join(root, 'b');
  const init = { initialize: true, create: true };
  await assert.rejects(openRunStore(a, { ...init, roots: [root] }), { code: 'RUN_STORE' });
  const stores = await Promise.all([openRunStore(a, init), openRunStore(a, init)]);
  assert.ok(stores[0]?.id);
  assert.equal(stores[0].id, stores[1]?.id);
  await mkdir(b, { mode: 0o700 });
  const unmarked = await openRunStore(b);
  await writeFile(join(b, newIdentity('run') + '.json'), '{}', { mode: 0o600 });
  await assert.rejects(unmarked.ids(), invalid);
  const marker = join(b, '.store.json');
  await copyFile(join(a, '.store.json'), marker);
  await assert.rejects(openRunStore(b), { code: 'RUN_STORE' });
  for (const body of ['{', 'null', '{}', '{"version":1,"id":"invalid"}', ' '.repeat(1048577)]) {
    await writeFile(marker, body);
    await assert.rejects(openRunStore(b), { code: 'RUN_STORE' });
  }
});
void test('private work paths, login records and stop requests enforce permissions and idempotence', async (t) => {
  const root = await temp(t);
  const store = await openRunStore(root, { initialize: true });
  const id = newIdentity('run');
  const work = store.workPath(id);
  await store.removeIdentities(id);
  await mkdir(work);
  await chmod(work, 0o755);
  await assert.rejects(store.removeIdentities(id), invalid);
  await assert.rejects(store.saveIdentities(id, {}), invalid);
  await chmod(work, 0o700);
  await writeFile(join(work, 'identities.json'), '{"test":{}}', { mode: 0o600 });
  await assert.rejects(store.readIdentities(id), invalid);
  await store.removeIdentities(id);
  await assert.rejects(store.saveIdentities(id, { test: { username: 'x'.repeat(1048576) } }), {
    code: 'RUN_RECORD_LIMIT',
  });
  assert.equal(await store.stopRequested(id), false);
  await store.requestStop(id);
  await store.requestStop(id);
  assert.equal(await store.stopRequested(id), true);
  await chmod(join(root, id + '.stop'), 0o644);
  await assert.rejects(store.stopRequested(id), invalid);
});
void test('a held journal lock refuses a second writer and releases after a failed mutation', async (t) => {
  const store = await openRunStore(await temp(t), { initialize: true });
  const id = newIdentity('run');
  await assert.rejects(
    store.lock(
      id,
      async () => {
        await assert.rejects(
          store.lock(id, () => assert.fail('second writer')),
          { code: 'RUN_BUSY' },
        );
        throw new Error('rollback');
      },
      true,
    ),
    /rollback/,
  );
  assert.equal(await store.lock(id, () => 42), 42);
});
void test('selection refuses mismatched and ambiguous runs while keeping missing trees addressable', async (t) => {
  const root = await temp(t);
  const store = await openRunStore(root, { initialize: true });
  const tree = join(root, 'gone');
  assert.equal(await scopedTree(tree), tree);
  assert.equal(await scopedTree(), await realpath(process.cwd()));
  const loop = join(root, 'cycle');
  await symlink(loop, loop);
  await assert.rejects(scopedTree(loop), { code: 'ELOOP' });
  assert.ok(store.id);
  const record: RunRecord = {
    version: 1,
    storeId: store.id,
    id: newIdentity('run'),
    generation: newIdentity('generation'),
    tree,
    createdAt: 1000,
    expiresAt: null,
    status: 'ready',
    engine: null,
    processes: [],
    resources: [],
  };
  await store.save(record);
  await assert.rejects(selectRun(store, root, record.id), { code: 'RUN_TREE_MISMATCH' });
  await store.save({ ...record, id: newIdentity('run') });
  await assert.rejects(selectRun(store, tree), { code: 'RUN_AMBIGUOUS' });
  assert.deepEqual(await selectRun(store, tree, record.id), record);
});
