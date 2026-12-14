import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openRunStore } from '../src/run/store.ts';
import { volumeIntent, volumeKey, type VolumeRecord } from '../src/run/volume-registry.ts';
import { manageVolumes } from '../src/run/volumes.ts';

void test('volume rm rechecks the daemon after inspection and keeps the record when identity changes', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-ve-')));
  const socket = join(base, 's');
  const tree = join(base, 'tree');
  const path = join(base, 'runs');
  const server = createServer();
  t.after(async () => {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(base, { recursive: true, force: true });
  });
  await mkdir(tree);
  await mkdir(path, { mode: 0o700 });
  const store = await openRunStore(path, { initialize: true });
  assert.ok(store.id);
  const record: VolumeRecord = {
    version: 1, store: store.id, tree, profile: null, engine: 'docker:original', source: 'data',
    id: randomUUID(), generation: randomUUID(), stamp: 'original', lease: null,
  };
  const key = volumeKey(record);
  const { name, marks } = volumeIntent(record);
  await store.withVolume(key, journal => journal.save(record));
  const calls: string[] = [];
  let daemon = 'original';
  let switchAfterInspect = true;
  server.on('request', (request, response) => {
    calls.push(request.method + ' ' + request.url);
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/v1.48/info') {
      response.end(JSON.stringify({ OSType: 'linux', OperatingSystem: 'Docker Desktop', ServerVersion: '28.0.0', ID: daemon }));
    } else if (request.method === 'GET' && request.url === '/v1.48/volumes/' + name) {
      if (switchAfterInspect) daemon = 'replacement';
      response.end(JSON.stringify({ Name: name, Labels: marks, CreatedAt: record.stamp }));
    } else {
      response.writeHead(500).end('{}');
    }
  });
  server.listen(socket);
  await once(server, 'listening');
  const values = { tree, 'run-store': path, 'docker-socket': socket, confirm: record.id };
  await assert.rejects(manageVolumes({ values, positionals: ['rm', record.source] }), { code: 'ENGINE_CHANGED' });
  assert.deepEqual(calls, ['GET /v1.48/info', 'GET /v1.48/volumes/' + name, 'GET /v1.48/info']);
  assert.deepEqual(await store.withVolume(key, journal => journal.read()), record);
  switchAfterInspect = false;
  daemon = 'original';
  const report = await manageVolumes({ values, positionals: ['inspect', record.source] });
  assert.equal(report.volumes[0]?.id, record.id);
  assert.equal(report.volumes[0]?.state, 'retained');
  assert.ok(calls.every(call => call.startsWith('GET ')));
});
