import assert from 'node:assert/strict';
import { writeSync } from 'node:fs';

// Only this fork observes the requests. Never forward a signal to an OS process group.
process.kill = (pid, signal): true => {
  assert.equal(pid, -process.pid);
  assert.ok(signal === 'SIGTERM' || signal === 'SIGKILL');
  writeSync(1, signal + '\n');
  const code = process.argv[2];
  if (code === 'ESRCH' || code === 'EPERM') throw Object.assign(new Error(code), { code });
  if (signal === 'SIGKILL' && process.connected) process.disconnect();
  return true;
};
await import('../../src/run/child-guard.ts');
process.send?.('ready');
