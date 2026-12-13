import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startPlugin } from '../src/plugins/host.ts';
import { hashTree } from '../src/plugins/tree.ts';
import { ports } from '../src/plugins/protocol.ts';

void test('a verified v1 session fixes the offered methods and closes once on abort', async () => {
  const directory = fileURLToPath(new URL('./fixtures/plugins/procfile-reader/', import.meta.url));
  const { sha256 } = await hashTree(directory);
  const controller = new AbortController();
  const session = await startPlugin({ name: 'procfile-reader', kind: 'reader', version: '0.1.0', sha256, directory },
    { signal: controller.signal });
  try {
    assert.ok(Object.isFrozen(session));
    assert.ok(Object.isFrozen(session.methods));
    assert.deepEqual(session.methods, ['read']);
    const method = ports.reader.methods.read;
    assert.ok(method);
    const params = { files: { Procfile: 'api: node app.js' } };
    const pending = session.call('read', params, method);
    controller.abort();
    await assert.rejects(pending, { code: 'PLUGIN_ABORTED' });
    await assert.rejects(session.call('read', params, method), { code: 'PLUGIN_ABORTED' });
  } finally {
    const closing = session.close();
    assert.equal(session.close(), closing);
    assert.equal((await closing).clean, false);
  }
});

void test('the selected reader exposes a schema-checked read operation', async () => {
  const { pluginProvider } = await import('../src/plugins/provider.ts');
  const directory = fileURLToPath(new URL('./fixtures/plugins/procfile-reader/', import.meta.url));
  const { sha256 } = await hashTree(directory);
  const provider = pluginProvider({
    name: 'procfile-reader', kind: 'reader', version: '0.1.0', sha256, directory, source: directory,
  });
  const session = await provider.open();
  try {
    assert.ok(Object.isFrozen(session));
    const { workloads } = await session.read({ files: { Procfile: 'app: node server.mjs' } });
    assert.equal(workloads[0]?.['id'], 'app');
  } finally {
    await session.close();
  }
});
