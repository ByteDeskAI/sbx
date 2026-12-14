import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { finished } from 'node:stream/promises';
import { guardReply, type GuardReply } from '../src/run/child-protocol.ts';

interface Observation {
  messages: GuardReply[];
  signals: string[];
  code: number;
  diagnostics: string;
}
const fixture = new URL('./fixtures/guard-signals.mts', import.meta.url);
const launch = { executable: process.execPath, args: ['-e', 'process.exit(7)'], env: {} };
async function observe(requests: object[], mode: 'normal' | 'ESRCH' | 'EPERM' = 'normal'): Promise<Observation> {
  const child = fork(fixture, [mode], { execArgv: [], detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const messages: GuardReply[] = [];
  const output: string[] = [];
  const errors: string[] = [];
  const signal = AbortSignal.timeout(15_000);
  try {
    assert.ok(child.stdout && child.stderr);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => output.push(chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => errors.push(chunk));
    let ready = false;
    child.on('message', (value: unknown) => {
      if (value === 'ready') {
        assert.equal(ready, false);
        ready = true;
        if (!requests.length) child.disconnect();
        for (const request of requests) child.send(request);
      } else {
        assert.ok(guardReply(value));
        messages.push(value);
      }
    });
    const exited: Promise<unknown[]> = once(child, 'exit', { signal });
    const [exit] = await Promise.all([
      exited, finished(child.stdout, { signal }), finished(child.stderr, { signal }),
    ]);
    const [code, termination]: unknown[] = exit;
    const diagnostics = errors.join('');
    assert.ok(ready, diagnostics);
    assert.equal(termination, null);
    assert.ok(typeof code === 'number');
    return { messages, signals: output.join('').trim().split('\n'), code, diagnostics };
  } finally {
    if (child.connected) child.disconnect();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

void test('guard launches once and reports the child result before draining its own group', async () => {
  const result = await observe([launch, launch]);
  assert.equal(result.code, 0, result.diagnostics);
  assert.deepEqual(result.signals, ['SIGTERM', 'SIGKILL']);
  const [started, ...rest] = result.messages;
  assert.ok(started && 'pid' in started && started.pid > 0);
  assert.deepEqual(rest, [{ code: 7, signal: null }, { draining: true }]);
});

void test('guard drains once after a failed launch, invalid request or disconnect', async () => {
  const failed = await observe([{ ...launch, executable: '/sbx-fixture/no-such-program' }]);
  assert.equal(failed.code, 0, failed.diagnostics);
  assert.deepEqual(failed.messages, [{ spawnFailed: true }, { draining: true }]);
  const stopping = await observe([{ stop: true }, launch, { stop: true }]);
  assert.deepEqual(stopping.messages, [{ draining: true }]);
  const disconnected = await observe([]);
  assert.deepEqual(disconnected.messages, []);
  for (const result of [failed, stopping, disconnected]) {
    assert.equal(result.code, 0, result.diagnostics);
    assert.deepEqual(result.signals, ['SIGTERM', 'SIGKILL']);
  }
});

void test('guard treats a vanished group as terminal and surfaces other delivery errors', async () => {
  for (const code of ['ESRCH', 'EPERM'] as const) {
    const result = await observe([{}], code);
    assert.equal(result.code, 1);
    assert.deepEqual(result.signals, ['SIGTERM']);
    assert.deepEqual(result.messages, []);
    if (code === 'EPERM') assert.match(result.diagnostics, /EPERM/);
    else assert.doesNotMatch(result.diagnostics, /ESRCH/);
  }
});
