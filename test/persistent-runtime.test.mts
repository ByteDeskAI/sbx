import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectRuns, downRun, startDockerRun } from '../src/run/supervisor.js';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { FakeEngine } from './conformance/fakes.ts';

void test('verified Docker storage survives down and expired GC, refuses concurrent use and missing data', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-volumes-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const [tree, store, grantStore] = [join(base, 'tree'), join(base, 'runs'), join(base, 'grants')];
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
    engine.objects.set(id, { kind: 'volume', name: id, id, stamp, labels, intent });
    return { id, stamp };
  };
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' }, instance: { ttlSeconds: 60 },
    services: { db: { run: 'container', workload: { image: 'example.invalid/db:1' }, storage: [
      { source: 'data', target: '/data', lifecycle: 'persistent' }, { source: 'tmp', target: '/tmp' },
    ] } },
  }));
  const authority = { launcher: fileURLToPath(new URL('../bin/sbx.js', import.meta.url)), grantStore };
  const review: unknown = await reviewTrust({ tree }, authority);
  assert.ok(review && typeof review === 'object' && 'reviewId' in review && typeof review.reviewId === 'string');
  await enrollTrust({ tree }, authority, review.reviewId);
  const start = async () => {
    const run: unknown = await startDockerRun({ tree }, authority, { store, engine });
    assert.ok(run && typeof run === 'object' && 'record' in run && run.record && typeof run.record === 'object');
    const { record } = run;
    assert.ok('id' in record && typeof record.id === 'string' && 'expiresAt' in record && typeof record.expiresAt === 'number' &&
      'resources' in record && Array.isArray(record.resources));
    const resources: unknown[] = record.resources;
    return { record: { id: record.id, expiresAt: record.expiresAt, resources } };
  };
  async function stop(id: string): Promise<unknown[]> {
    const report: unknown = await downRun({ tree, store, engine, id });
    assert.ok(report && typeof report === 'object' && 'issues' in report && Array.isArray(report.issues));
    const issues: unknown[] = report.issues;
    return issues;
  }
  const first = await start();
  const volume = [...engine.objects.values()].find(({ labels }) => labels['io.sandbox.volume']);
  assert.ok(volume);
  assert.equal(first.record.resources.filter(item => item && typeof item === 'object' && 'kind' in item && item.kind === 'volume').length, 1);
  await assert.rejects(start(), { code: 'VOLUME_BUSY' });
  await assert.rejects(start(), { code: 'VOLUME_BUSY' });
  engine.offline = true;
  assert.ok((await stop(first.record.id)).length);
  engine.offline = false;
  await assert.rejects(start(), { code: 'VOLUME_BUSY' });
  assert.deepEqual((await stop(first.record.id)), []);
  assert.deepEqual([...engine.objects.keys()], [volume.id]);
  const second = await start();
  const clock = () => second.record.expiresAt + 1;
  const report: { candidates: { id: string }[] } = await collectRuns({ tree, store, engine, clock, apply: true });
  assert.ok(report.candidates.some(({ id }) => id === second.record.id));
  assert.deepEqual([...engine.objects.keys()], [volume.id]);
  assert.equal(engine.objects.get(volume.id), volume);
  engine.objects.delete(volume.id);
  await assert.rejects(start(), { code: 'VOLUME_MISMATCH' });
  assert.equal(engine.objects.size, 0);
});
