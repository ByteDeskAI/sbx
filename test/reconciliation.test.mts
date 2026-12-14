import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { newIdentity } from '../src/domain/identity.ts';
import { marks, objectName, type RunRecord, type ResourceRecord } from '../src/run/journal.ts';
import { eligible, expiryReason, reconcile, type RecoveryEngine, type Recovery } from '../src/run/recovery.ts';
import { openRunStore } from '../src/run/store.ts';
import { present } from './json.mts';

async function fixture(t: TestContext) {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-reconcile-')));
  t.after(() => rm(tree, {recursive: true, force: true}));
  const store = await openRunStore(join(tree, 'runs'), {initialize: true, create: true});
  const record: RunRecord = {
    version: 1, tree, id: newIdentity('run'), generation: newIdentity('generation'), storeId: present(store.id),
    createdAt: 1, expiresAt: null, status: 'ready', resources: [], processes: [], engine: 'fake:local',
  };
  const token = newIdentity('resource');
  const resource: ResourceRecord = {kind: 'container', logical: 'app', state: 'recorded', id: 'container-one',
    token, name: objectName(record, {token})};
  const live = {id: resource.id, labels: marks(record, resource), running: false};
  const engine: RecoveryEngine = {
    identify: async () => 'fake:local', inspect: async () => live,
    remove: () => assert.fail('must not remove any object'),
  };
  return {store, tree, record, engine, live, resource};
}

void test('collection needs affirmative evidence before classifying a run as dead', async t => {
  const {record, engine, resource, live, tree} = await fixture(t);
  const now = () => 20;
  const reason = (runtime: Recovery = {engine}) => eligible(record, now, runtime);
  assert.equal(await reason(), null);
  record.resources.push(resource);
  assert.equal(await reason({}), null);
  for (const reply of [{...live, running: true}, {...live, active: true}, {...live, labels: {}},
    {id: live.id, labels: live.labels}]) {
    engine.inspect = async () => reply;
    assert.equal(await reason(), null);
  }
  engine.inspect = async () => { throw new Error('offline'); };
  assert.equal(await reason(), null);
  engine.inspect = async () => live;
  assert.equal(await reason(), 'dead');
  engine.inspect = async () => null;
  assert.equal(await reason(), 'dead');
  record.processes.push({pid: 103, start: 'birth', state: 'recorded'});
  assert.equal(await reason(), null);
  assert.equal(await reason({engine, processes: {inspect: async () => null, stop: () => assert.fail()}}), 'dead');
  record.expireWhenTreeVanishes = true;
  assert.equal(await expiryReason(record, now), null);
  record.tree = join(tree, 'vanished');
  assert.equal(await reason(), 'tree-vanished');
  record.expiresAt = 20;
  assert.equal(await reason(), 'expired');
  for (const [status, expected] of [['stopping', 'pending'], ['failed', 'failed'], ['stopped', null]] as const) {
    record.status = status;
    assert.equal(await reason(), expected);
  }
});

void test('failed engine removals preserve exact records for retry and retain the failure class', async t => {
  const {store, record, engine, resource} = await fixture(t);
  record.resources.push(resource);
  for (const code of ['OWNERSHIP_MISMATCH', 'ENGINE_UNAVAILABLE', 'OTHER']) {
    engine.remove = async () => { throw Object.assign(new Error('unavailable'), {code}); };
    const result = await reconcile(store, record, {engine});
    assert.deepEqual(result.issues.map(issue => issue.code), [code === 'OTHER' ? 'REMOVE_FAILED' : code]);
    const saved = await store.read(record.id);
    assert.equal(saved.status, 'stopping');
    assert.deepEqual(saved.resources, [resource]);
    assert.equal(resource.state, 'recorded');
  }
  engine.inspect = async () => null;
  const done = await reconcile(store, record, {engine});
  assert.deepEqual(done.issues, []);
  assert.equal(done.record.status, 'stopped');
  assert.equal(done.record.resources[0]?.state, 'removed');
  assert.deepEqual(await reconcile(store, record, {}), done);
});

void test('unavailable process inspection and volume lease failures keep cleanup pending', async t => {
  const {store, record} = await fixture(t);
  record.processes.push({pid: 127, start: 'one', state: 'recorded'});
  for (const runtime of [{}, {processes: {inspect: async () => undefined, stop: () => assert.fail()}},
    {processes: {inspect: async () => { throw new Error('offline'); }, stop: () => assert.fail()}}]) {
    const result = await reconcile(store, record, runtime);
    assert.deepEqual(result.issues.map(issue => issue.code), ['PROCESS_UNAVAILABLE']);
    assert.equal(record.processes[0]?.state, 'recorded');
  }
  record.volumeKeys = ['a'.repeat(64)];
  const retry = await reconcile({...store, withVolume: () => { throw new Error('busy'); }}, record,
    {processes: {inspect: async () => null, stop: () => assert.fail()}});
  assert.deepEqual(retry.issues.map(issue => [issue.code, issue.kind]), [['REMOVE_FAILED', 'volume-lease']]);
  assert.equal(record.processes[0]?.state, 'removed');
  assert.equal(record.status, 'stopping');
});

void test('managed cleanup preserves pending build backups and retries identity cleanup', async t => {
  const {store, record} = await fixture(t);
  record.managed = true;
  const work = store.workPath(record.id);
  const folder = join(work, 'tmp', 'build-backup');
  const pending = join(folder, 'pending.json');
  await mkdir(work, {mode: 0o700});
  await mkdir(folder, {recursive: true, mode: 0o700});
  await writeFile(pending, 'pending');
  const first = await reconcile({...store, removeIdentities: () => { throw new Error('busy'); }}, record, {});
  assert.equal(first.issues[0]?.code, 'REMOVE_FAILED');
  const next = await reconcile(store, record, {});
  assert.deepEqual(next.issues.map(issue => [issue.code, issue.backup]), [['BUILD_RESTORE_PENDING', folder]]);
  assert.equal(await readFile(pending, 'utf8'), 'pending');
  await rm(pending);
  assert.equal((await reconcile(store, record, {})).record.status, 'stopped');
  await assert.rejects(readFile(work), {code: 'ENOENT'});
});
