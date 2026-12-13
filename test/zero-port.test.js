import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runtimeProviders } from '../src/run/providers.js';
import { downRun, startDockerRun } from '../src/run/supervisor.js';
import { enrollTrust, reviewTrust } from '../src/trust/index.js';

const image = process.env.SBX_TEST_NODE_IMAGE;
test('an isolated Node workload starts without publishing a port', { skip: !image }, async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-zero-port-')));
  const [tree, store, grantStore] = ['tree', 'runs', 'grants'].map((key) => join(base, key));
  for (const path of [tree, store, grantStore]) await mkdir(path, { mode: 0o700 });
  const engine = runtimeProviders.get('docker').open({ socket: process.env.SBX_TEST_DOCKER_SOCKET });
  const authority = { launcher: fileURLToPath(new URL('../bin/sbx.js', import.meta.url)), grantStore };
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' },
    services: { worker: { run: 'container', workload: { image }, argv: ['node', '-e', 'setInterval(() => {}, 10000)'] } },
  }));
  await enrollTrust({ tree }, authority, (await reviewTrust({ tree }, authority)).reviewId);
  t.after(() => engine.close());
  const { record, result } = await startDockerRun({ tree }, authority, { store, engine });
  try {
    assert.deepEqual(result.publications, []);
  } finally {
    assert.deepEqual((await downRun({ store, tree, id: record.id, engine })).issues, []);
    await rm(base, { recursive: true, force: true });
  }
});
