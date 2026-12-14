import assert from 'node:assert/strict';
import children from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';

const mode = process.argv[2];
const signals: string[] = [];
let stops = 0;
class Guard extends EventEmitter {
  pid = mode === 'spawn' ? undefined : 25;
  connected = mode !== 'offline' && mode !== 'spawn';
  exitCode = mode === 'exited' ? 1 : null;
  signalCode = mode === 'signalled' ? 'SIGTERM' : null;
  kill(signal: string): void { signals.push(signal); }
  send(value: object, done: (error: Error | null) => void): void {
    if ('stop' in value) {
      stops++;
      done(mode === 'invalid' ? null : new Error('closed'));
      return;
    }
    if (mode === 'launch') done(new Error('send failed'));
    else {
      done(null);
      this.emit('message', { pid: 0 });
    }
    this.emit('close', 1, null);
  }
}

mock.method(children, 'fork', () => {
  const child = new Guard();
  if (!child.pid) queueMicrotask(() => {
    child.emit('error', new Error('spawn failed'));
    child.emit('close', 1, null);
  });
  return child;
});
syncBuiltinESMExports();
process.on('exit', () => {
  assert.equal(stops, mode === 'spawn' || mode === 'offline' ? 0 : 1);
  assert.deepEqual(signals, mode === 'launch' ? ['SIGTERM'] : []);
});
await import('../../src/run/child-monitor.ts');
process.send?.('ready');
