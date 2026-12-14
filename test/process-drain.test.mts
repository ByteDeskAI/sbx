import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { processAdapter } from '../src/run/processes.ts';

for (const occupied of [false, true]) {
  void test('retiring an exited native workload waits for ' + (occupied ? 'failed' : 'verified') + ' drain without another stop', async t => {
    const workPath = await mkdtemp(join(tmpdir(), 'sbx-drain-'));
    t.after(() => rm(workPath, { recursive: true, force: true }));
    const adapter = processAdapter();
    const handle = await adapter.start({
      workPath,
      async recordProcess({ start }) {
        if (occupied) await writeFile(join(workPath, 'drain-' + start), 'existing', { flag: 'wx' });
      },
      async retireProcess() {},
    }, { executable: process.execPath, args: ['-e', 'process.exit(98)'], env: {} },
    () => {}, AbortSignal.timeout(15_000));
    const send = t.mock.method(handle.child, 'send');
    assert.deepEqual(await handle.exit, { code: 98, signal: null });
    const receipt = join(workPath, 'drain-' + handle.identity.start);
    if (occupied) {
      await assert.rejects(adapter.stop(handle), { code: 'PROCESS_UNAVAILABLE' });
      assert.equal(await readFile(receipt, 'utf8'), 'existing');
    } else {
      await adapter.stop(handle);
      assert.equal(await readFile(receipt, 'utf8'), handle.identity.pid + ' ' + handle.identity.start);
      await adapter.forget(handle, workPath);
      await assert.rejects(readFile(receipt), { code: 'ENOENT' });
    }
    assert.equal(handle.closed, true);
    assert.equal(handle.proven, !occupied);
    assert.equal(send.mock.callCount(), 0);
  });
}
