import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { childEntry, guardReply, launch, monitored, monitorReply, type MonitorReply } from '../src/run/child-protocol.ts';

const command = { executable: process.execPath, args: ['-e', 'process.exit(7)'], env: {} };
void test('child protocol validates launch fields and distinguishes monitor requests', () => {
  for (const input of [null, 1, {}, { ...command, stop: false }, { ...command, executable: 1 }, { ...command, args: {} },
    { ...command, args: [1] }, { ...command, cwd: null }, { ...command, env: null }, { ...command, env: 'bad' },
    { ...command, env: [] }, { ...command, env: { value: false } }]) assert.equal(launch(input), false);
  assert.ok(launch(command));
  assert.ok(launch({ ...command, cwd: '/', env: { value: 'yes' } }));
  assert.equal(monitored(command), false);
  assert.equal(monitored({ ...command, receipt: 1 }), false);
  assert.equal(monitored({ ...command, receipt: 'path', token: 1 }), false);
  assert.ok(monitored({ ...command, receipt: 'path', token: 'nonce' }));
});

void test('monitor replies require guard identity on startup and never expose draining messages', () => {
  for (const input of [null, 1, {}, { pid: 0 }, { pid: 1.5 }, { pid: Number.MAX_SAFE_INTEGER + 1 },
    { draining: 1 }, { spawnFailed: false }, { code: 0.5, signal: null }, { code: 1 }, { code: 1, signal: 0 }]) {
    assert.equal(guardReply(input), false);
    assert.equal(monitorReply(input), false);
  }
  for (const input of [{ pid: 1 }, { pid: 1, guard: -1 }, { draining: true }]) {
    assert.ok(guardReply(input));
    assert.equal(monitorReply(input), false);
  }
  for (const input of [{ pid: 1, guard: 2 }, { code: null, signal: 'SIGTERM' }, { code: 0, signal: null }, { spawnFailed: true }]) {
    assert.ok(guardReply(input));
    assert.ok(monitorReply(input));
  }
});

interface MonitorResult { pid: number; code: number; messages: MonitorReply[] }
async function monitor(requests: object[]): Promise<MonitorResult> {
  const child = fork(childEntry('child-monitor'), [], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const messages: MonitorReply[] = [];
  const closed = once(child, 'close', { signal: AbortSignal.timeout(15000) });
  child.on('message', (reply: unknown) => {
    assert.ok(monitorReply(reply));
    messages.push(reply);
  });
  try {
    assert.ok(child.pid);
    for (const request of requests) child.send(request);
    const event: unknown[] = await closed;
    const [code, signal] = event;
    assert.equal(signal, null);
    assert.ok(typeof code === 'number');
    return { pid: child.pid, code, messages };
  } finally {
    if (child.connected) child.disconnect();
  }
}

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'sbx-monitor-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  return { ...command, cwd, token: 'local-fixture', receipt: join(cwd, 'receipt') };
}

void test('native monitor launches once and records a private receipt only after the guard drains', async t => {
  const request = await fixture(t);
  const result = await monitor([request, request]);
  assert.equal(result.code, 0);
  const [started, exited] = result.messages;
  assert.equal(result.messages.length, 2);
  assert.ok(started && 'pid' in started);
  assert.notEqual(started.pid, started.guard);
  assert.notEqual(started.guard, result.pid);
  assert.deepEqual(exited, { code: 7, signal: null });
  assert.equal(await readFile(request.receipt, 'utf8'), result.pid + ' ' + request.token);
  assert.equal((await stat(request.receipt)).mode & 0o777, 0o600);
});

void test('monitor rejects malformed launches and preserves an existing receipt on spawn failure', async t => {
  const request = await fixture(t);
  const malformed = await monitor([{ ...request, args: [false] }]);
  assert.deepEqual(malformed.messages, []);
  await assert.rejects(stat(request.receipt), { code: 'ENOENT' });
  await writeFile(request.receipt, 'previous', { flag: 'wx' });
  const failed = await monitor([{ ...request, executable: join(request.cwd, 'missing') }]);
  assert.deepEqual(failed.messages, [{ spawnFailed: true }]);
  assert.equal(failed.code, 1);
  assert.equal(await readFile(request.receipt, 'utf8'), 'previous');
});

void test('monitor stops a malformed guard and signals only a still-running guard on failed IPC', async t => {
  const request = await fixture(t);
  for (const mode of ['invalid', 'launch', 'exited', 'signalled', 'offline', 'spawn']) {
    const child = fork(new URL('./fixtures/monitor-errors.mts', import.meta.url), [mode],
      { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    const replies: unknown[] = [];
    let errors = '';
    child.stderr?.setEncoding('utf8').on('data', (text: string) => { errors += text; });
    child.on('message', (message: unknown) => {
      if (message === 'ready') child.send(request);
      else replies.push(message);
    });
    try {
      const exit: unknown[] = await once(child, 'close', { signal: AbortSignal.timeout(15000) });
      assert.equal(errors, '', mode + ': ' + errors);
      assert.deepEqual(exit, [mode === 'spawn' ? 0 : 1, null], mode);
      assert.deepEqual(replies, mode === 'spawn' ? [{ spawnFailed: true }] : []);
      await assert.rejects(stat(request.receipt), { code: 'ENOENT' });
    } finally {
      if (child.connected) child.disconnect();
    }
  }
});
