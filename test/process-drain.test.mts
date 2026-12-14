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

void test('native launch failure retires the recorded identity and removes the drain receipt', async t => {
  const workPath = await mkdtemp(join(tmpdir(), 'sbx-native-start-'));
  t.after(() => rm(workPath, { recursive: true, force: true }));
  const adapter = processAdapter();
  const recorded: string[] = [], retired: string[] = [];
  await assert.rejects(adapter.start({
    workPath,
    async recordProcess({ start }) { recorded.push(start); },
    async retireProcess({ start }) { retired.push(start); },
  }, { executable: join(workPath, 'absent'), args: [], env: {} }, () => {}, AbortSignal.timeout(15000)),
  { code: 'PROCESS_START' });
  assert.equal(recorded.length, 1);
  assert.deepEqual(retired, recorded);
  await assert.rejects(readFile(join(workPath, 'drain-' + recorded[0])), { code: 'ENOENT' });
});

void test('each captured stream flushes on exit and invalid receipt directories propagate their error', async t => {
  const workPath = await mkdtemp(join(tmpdir(), 'sbx-capture-'));
  t.after(() => rm(workPath, { recursive: true, force: true }));
  const adapter = processAdapter();
  const seen: string[] = [];
  let flushed = 0;
  const handle = await adapter.start({ workPath, async recordProcess() {}, async retireProcess() {} },
    { executable: process.execPath, args: ['-e', 'console.log("first");console.error("second")'], env: {} },
    chunk => seen.push(chunk.toString().trim()), AbortSignal.timeout(15000),
    log => Object.assign((chunk: Buffer) => log(chunk), { flush: () => { flushed++; } }));
  await handle.drained;
  assert.equal(flushed, 2);
  assert.deepEqual(seen.sort(), ['first', 'second']);
  const other = processAdapter();
  await assert.rejects(other.stop(handle), TypeError);
  await assert.rejects(other.inspect(handle.identity.pid, handle.identity, join(workPath, 'drain-' + handle.identity.start)),
    { code: 'ENOTDIR' });
  await adapter.forget(handle, workPath);
});

void test('monitor startup failures retire only journaled identities and signal only the original handle', async t => {
  const { default: children } = await import('node:child_process');
  const { EventEmitter } = await import('node:events');
  const { syncBuiltinESMExports } = await import('node:module');
  const workPath = await mkdtemp(join(tmpdir(), 'sbx-guard-'));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(workPath, { recursive: true, force: true });
  });
  const events: string[] = [];
  let mode = '';
  class Monitor extends EventEmitter {
    pid = mode === 'spawn' ? undefined : 501;
    connected = true;
    send(request: object, done: (error: Error | null) => void): void {
      if ('stop' in request) {
        events.push('stop');
        this.connected = false;
        done(mode === 'send' ? new Error('closed') : null);
        this.emit('close', 0, null);
      } else if (mode === 'send') done(new Error('closed'));
      else {
        done(null);
        this.emit('message', { pid: 42 });
      }
    }
    kill(signal: string): void { events.push(signal); }
  }
  t.mock.method(children, 'fork', () => {
    const child = new Monitor();
    if (!child.pid) queueMicrotask(() => {
      child.emit('error', new Error('spawn failed'));
      child.emit('close', 1, null);
    });
    return child;
  });
  syncBuiltinESMExports();
  const journal = { workPath, recordProcess: async () => { events.push('record'); },
    retireProcess: async () => { events.push('retire'); } };
  for (mode of ['spawn', 'malformed', 'send']) {
    events.length = 0;
    const adapter = processAdapter();
    await assert.rejects(adapter.start(journal, { executable: 'fixture', args: [], env: {} }, () => {},
      AbortSignal.timeout(5000)), { code: 'PROCESS_START' });
    assert.deepEqual(events, mode === 'spawn' ? [] : ['record', 'stop', ...(mode === 'send' ? ['SIGTERM'] : []), 'retire']);
    assert.equal(await adapter.inspect(501), undefined);
  }
});
