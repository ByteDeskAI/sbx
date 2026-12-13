import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectRuns, downRun, startDockerRun } from '../src/run/supervisor.js';
import { enrollTrust, reviewTrust } from '../src/trust/index.js';
import { FakeEngine } from './conformance/fakes.ts';

test('verified Docker storage survives down and expired GC, refuses concurrent use and missing data', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-volumes-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const [tree, store, grantStore] = ['tree', 'runs', 'grants'].map((key) => join(base, key));
  for (const path of [tree, store, grantStore]) await mkdir(path, { mode: 0o700 });
  const engine = new FakeEngine();
  engine.type = 'docker';
  const capabilities = engine.capabilities();
  engine.capabilities = () => [...capabilities, 'persistent-volumes'];
  const create = engine.create.bind(engine);
  engine.create = async (intent) => {
    if (!intent.marks['io.sandbox.volume']) return create(intent);
    const { name: id, marks: labels } = intent;
    const stamp = 'created';
    engine.objects.set(id, { kind: 'volume', id, stamp, labels, intent });
    return { id, stamp };
  };
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' }, instance: { ttlSeconds: 60 },
    services: { db: { run: 'container', workload: { image: 'example.invalid/db:1' }, storage: [
      { source: 'data', target: '/data', lifecycle: 'persistent' }, { source: 'tmp', target: '/tmp' },
    ] } },
  }));
  const authority = { launcher: fileURLToPath(new URL('../bin/sbx.js', import.meta.url)), grantStore };
  await enrollTrust({ tree }, authority, (await reviewTrust({ tree }, authority)).reviewId);
  const start = () => startDockerRun({ tree }, authority, { store, engine });
  const first = await start();
  const volume = [...engine.objects.values()].find(({ labels }) => labels['io.sandbox.volume']);
  assert.ok(volume);
  assert.equal(first.record.resources.filter(({ kind }) => kind === 'volume').length, 1);
  await assert.rejects(start(), { code: 'VOLUME_BUSY' });
  await assert.rejects(start(), { code: 'VOLUME_BUSY' });
  engine.offline = true;
  assert.ok((await downRun({ tree, store, engine, id: first.record.id })).issues.length);
  engine.offline = false;
  await assert.rejects(start(), { code: 'VOLUME_BUSY' });
  assert.deepEqual((await downRun({ tree, store, engine, id: first.record.id })).issues, []);
  assert.deepEqual([...engine.objects.keys()], [volume.id]);
  const second = await start();
  const clock = () => second.record.expiresAt + 1;
  const report = await collectRuns({ tree, store, engine, clock, apply: true });
  assert.ok(report.candidates.some(({ id }) => id === second.record.id));
  assert.deepEqual([...engine.objects.keys()], [volume.id]);
  assert.equal(engine.objects.get(volume.id), volume);
  engine.objects.delete(volume.id);
  await assert.rejects(start(), { code: 'VOLUME_MISMATCH' });
  assert.equal(engine.objects.size, 0);
});
