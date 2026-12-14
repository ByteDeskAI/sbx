import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from '../src/run/cli.ts';
import { defaultGrantStore, defaultRunStore } from '../src/stores.ts';
import { openRunStore } from '../src/run/store.ts';
import { reviewTrust, enrollTrust } from '../src/trust/index.ts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
type Values = Parameters<typeof runCommand>[1];
const unexpected = (): never => assert.fail('unexpected CLI output');
const invoke = (command: string, values: Values, id?: string) =>
  runCommand(command, values, id, launcher, unexpected, unexpected);

async function isolated(t: TestContext): Promise<string> {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sbx-cli-')));
  const saved = new Map(['HOME', 'XDG_CONFIG_HOME'].map((key) => [key, process.env[key]]));
  t.after(async () => {
    for (const [key, value] of saved)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    await rm(home, { recursive: true, force: true });
  });
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, 'config');
  const tree = join(home, 'tree');
  await mkdir(tree);
  assert.equal(dirname(defaultRunStore()), home);
  return tree;
}

void test('an absent default store has no side effects and differs from a missing named store', async (t) => {
  const tree = await isolated(t);
  assert.deepEqual(await invoke('ls', { tree }), { version: 1, runs: [], pending: [] });
  assert.deepEqual(await invoke('gc', { all: true, apply: true }), {
    version: 1,
    apply: true,
    candidates: [],
    results: [],
  });
  for (const command of ['status', 'logs', 'logins', 'down', 'check'])
    await assert.rejects(invoke(command, { tree }), { code: 'RUN_NOT_FOUND' });
  assert.deepEqual(await readdir(dirname(tree)), ['tree']);
  await assert.rejects(invoke('ls', { tree, 'run-store': defaultRunStore() }), { code: 'RUN_STORE' });
  const file = join(tree, 'file');
  await writeFile(file, '');
  process.env['HOME'] = file;
  await assert.rejects(invoke('ls', { tree }), { code: 'ENOTDIR' });
});

void test('empty journal selection and failed watches restore signal handlers', async (t) => {
  const tree = await isolated(t);
  const store = defaultRunStore();
  await openRunStore(store, { initialize: true, create: true });
  const listeners = process.listeners('SIGINT');
  for (const command of ['status', 'logs', 'logins', 'down', 'check'])
    await assert.rejects(invoke(command, { tree, watch: true }), { code: 'RUN_NOT_FOUND' });
  assert.deepEqual(process.listeners('SIGINT'), listeners);
  assert.deepEqual(await invoke('gc', { tree }), { version: 1, apply: false, candidates: [], results: [] });
});

void test('a trusted one-shot run opens the default store and releases CLI signal handlers', async (t) => {
  const tree = await isolated(t);
  const authority = { launcher, grantStore: defaultGrantStore(), executableDirs: [dirname(process.execPath)] };
  await mkdir(authority.grantStore, { mode: 0o700 });
  await writeFile(
    join(tree, 'sandbox.yaml'),
    JSON.stringify({
      apiVersion: 'sandbox/v1alpha1',
      source: { kind: 'overlay' },
      jobs: { stage: { argv: [process.execPath, '-e', 'process.exit(0)'], stage: 'beforeReady' } },
    }),
  );
  const { reviewId } = await reviewTrust({ tree }, authority);
  await enrollTrust({ tree }, authority, reviewId);
  const interrupts = process.listeners('SIGINT'),
    terminations = process.listeners('SIGTERM');
  const ready: string[] = [];
  const outcome = await runCommand(
    'up',
    { tree },
    undefined,
    launcher,
    (report) => {
      assert.ok(report && typeof report === 'object' && 'id' in report && typeof report.id === 'string');
      ready.push(report.id);
      process.emit('SIGINT', 'SIGINT');
    },
    unexpected,
  );
  assert.equal(outcome, undefined);
  assert.equal(ready.length, 1);
  const [id] = ready;
  assert.ok(id);
  assert.deepEqual(process.listeners('SIGINT'), interrupts);
  assert.deepEqual(process.listeners('SIGTERM'), terminations);
  const logs = await invoke('logs', { tree }, id);
  assert.ok(logs && 'id' in logs);
  assert.equal(logs.id, id);
  const events: string[] = [];
  await runCommand('status', { tree, watch: true }, id, launcher, unexpected, (line) => {
    events.push(line);
  });
  assert.match(events.join(' '), /stopped/);
  assert.deepEqual(process.listeners('SIGINT'), interrupts);
});

void test('legacy journal selection keeps missing and malformed identities distinct and scopes cleanup', async t => {
  const tree = await isolated(t);
  const { newIdentity } = await import('../src/domain/identity.ts');
  const { listRuns, publicRun } = await import('../src/run/query.ts');
  const { manageVolumes } = await import('../src/run/volumes.ts');
  const store = await openRunStore(defaultRunStore(), { initialize: true, create: true });
  assert.ok(store.id);
  const id = newIdentity('run');
  const record: import('../src/run/journal.ts').RunRecord = {
    version: 1, id, storeId: store.id, generation: newIdentity('generation'), tree, status: 'ready',
    engine: null, managed: true, processes: [], resources: [], createdAt: 1, expiresAt: null,
  };
  await store.lock(id, () => store.save(record), true);
  await mkdir(store.workPath(id), { mode: 0o700 });
  await assert.rejects(invoke('logins', { tree }, id), { code: 'RUN_LOGINS_UNAVAILABLE' });
  const identities = { guest: { username: 'fixture' } };
  await store.saveIdentities(id, identities);
  assert.deepEqual(await invoke('logins', { tree }, id), { version: 1, id, identities });
  await writeFile(join(store.workPath(id), 'identities.json'), '[]');
  await assert.rejects(invoke('logins', { tree }, id), { code: 'RUN_RECORD_INVALID' });
  for (const summary of [{}, { evidence: null }, { evidence: { validUntil: 2 } }]) {
    assert.equal(publicRun({ ...record, summary }, 2).status, 'unknown');
  }
  const ids = [id, newIdentity('run')].sort();
  const second = ids.find(other => other !== id);
  assert.ok(second);
  await store.lock(second, () => store.save({ ...record, id: second, status: 'stopping' }), true);
  const third = newIdentity('run');
  await store.lock(third, () => store.save({ ...record, id: third, createdAt: 2, tree: dirname(tree) }), true);
  const all = await listRuns({ tree, all: true, store: defaultRunStore() });
  assert.deepEqual(all.runs.map(row => row.id), [third, ...ids]);
  assert.deepEqual(all.pending, [second]);
  await assert.rejects(manageVolumes({ values: { tree, profile: 'local' }, positionals: ['inspect', 'data'] }),
    { code: 'ENGINE_SOCKET_REQUIRED' });
  const values = { tree, 'docker-socket': join(tree, 'absent') };
  const cleanup = await invoke('down', values, id);
  assert.ok(cleanup && 'issues' in cleanup);
  assert.deepEqual(cleanup.issues, []);
  assert.equal((await store.read(id)).status, 'stopped');
  assert.equal((await store.read(third)).status, 'ready');
});
