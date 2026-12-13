import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openRunStore } from '../src/run/store.js';
import { volumeIntent, volumeKey } from '../src/run/volume-registry.js';
import { manageVolumes } from '../src/run/volumes.js';

test('only a matching inactive volume can be removed with its exact confirmation ID', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-rm-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const tree = join(base, 'tree');
  const path = join(base, 'store');
  const socket = join(base, 's');
  await mkdir(tree);
  await mkdir(path, { mode: 0o700 });
  const store = await openRunStore(path, { initialize: true });
  const entry = {
    version: 1, id: randomUUID(), store: store.id, generation: randomUUID(), source: 'data',
    stamp: 'created', engine: 'docker:fixture', tree, profile: null, lease: randomUUID(),
  };
  const { name, marks } = volumeIntent(entry);
  const key = volumeKey(entry);
  await store.withVolume(key, (journal) => journal.save(entry));
  let foreign = false;
  let deleted = false;
  const server = createServer((request, reply) => {
    reply.setHeader('Content-Type', 'application/json');
    if (request.url === '/v1.48/info') return reply.end(JSON.stringify({
      OSType: 'linux', OperatingSystem: 'Docker Desktop', ServerVersion: '28.0.0', ID: 'fixture',
    }));
    assert.equal(request.url, '/v1.48/volumes/' + name);
    if (request.method === 'DELETE') {
      deleted = true;
      reply.writeHead(204);
      return reply.end();
    }
    if (deleted) {
      reply.writeHead(404);
      return reply.end();
    }
    reply.end(JSON.stringify({ Name: name, CreatedAt: entry.stamp, Labels: foreign ? {} : marks }));
  });
  await new Promise((resolve) => server.listen(socket, resolve));
  t.after(() => server.close());
  const values = { tree, 'run-store': path, 'docker-socket': socket, confirm: entry.id };
  const remove = () => manageVolumes({ values, positionals: ['rm', 'data'] });
  assert.equal((await manageVolumes({ values, positionals: ['ls'] })).volumes[0].state, 'attached');
  await assert.rejects(remove(), { code: 'VOLUME_BUSY' });
  await store.withVolume(key, (journal) => journal.save({ ...entry, lease: null }));
  const report = await manageVolumes({ values, positionals: ['inspect', 'data'] });
  assert.equal(report.volumes[0].id, entry.id);
  values.confirm = randomUUID();
  await assert.rejects(remove(), { code: 'VOLUME_CONFIRM' });
  values.confirm = entry.id;
  foreign = true;
  await assert.rejects(remove(), { code: 'VOLUME_MISMATCH' });
  assert.equal(deleted, false);
  foreign = false;
  assert.equal((await remove()).removed, entry.id);
  assert.ok(deleted);
  assert.deepEqual(await store.volumeKeys(), []);
});
