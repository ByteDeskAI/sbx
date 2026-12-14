import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDocker, startFixture, stopFixture } from './fixtures/docker-run.ts';

const image = process.env['SBX_TEST_NODE_IMAGE'];
void test('an isolated Node workload starts without publishing a port', { skip: !image }, async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-zero-port-')));
  const [tree, store, grantStore] = [join(base, 'tree'), join(base, 'runs'), join(base, 'grants')];
  for (const path of [tree, store, grantStore]) await mkdir(path, { mode: 0o700 });
  const engine = openDocker(process.env['SBX_TEST_DOCKER_SOCKET']);
  const authority = { launcher: fileURLToPath(new URL('../bin/sbx.ts', import.meta.url)), grantStore };
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' },
    services: { worker: { run: 'container', workload: { image }, argv: ['node', '-e', 'setInterval(() => {}, 10000)'] } },
  }));
  t.after(() => engine.close());
  const { record, result } = await startFixture({ tree, authority, store, engine });
  try {
    assert.deepEqual(result.publications, []);
  } finally {
    await stopFixture({ store, tree, id: record.id, engine });
    await rm(base, { recursive: true, force: true });
  }
});
