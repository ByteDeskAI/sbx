import { fork, type ChildProcess } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { childEntry, guardReply, monitored, type MonitorReply } from './child-protocol.ts';

const guardPath = childEntry('child-guard');
let guard: ChildProcess | undefined;
let stopping = false;
function send(message: MonitorReply) {
  if (process.connected && process.send) process.send(message, () => {});
}
function stop() {
  if (stopping) return;
  stopping = true;
  if (!guard) {
    if (process.connected) process.disconnect();
    return;
  }
  const active = guard;
  if (active.connected) active.send({ stop: true }, (error) => {
    if (error && active.exitCode === null && active.signalCode === null) active.kill('SIGTERM');
  });
}

if (process.send) {
  process.on('SIGTERM', stop);
  process.on('disconnect', stop);
  process.on('message', (message: unknown) => {
    if (!monitored(message)) return stop();
    const { receipt, token, ...config } = message;
    if (stopping || guard) return;
    const child = fork(guardPath, [], {
      detached: true, env: {}, execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    guard = child;
    let draining = false;
    child.on('message', (message) => {
      if (!guardReply(message)) return stop();
      if ('draining' in message) draining = true;
      else if ('pid' in message) {
        if (child.pid) send({ pid: message.pid, guard: child.pid });
      }
      else send(message);
    });
    child.on('error', () => send({ spawnFailed: true }));
    child.once('close', (_code, signal) => {
      try {
        if (draining && signal === 'SIGKILL') {
          // The guard signaled its own group and the monitor observed its exit
          // through the original child handle, even if the CLI is already gone.
          writeFileSync(receipt, process.pid + ' ' + token, { flag: 'wx', mode: 0o600, flush: true });
          chmodSync(receipt, 0o600);
        } else if (child.pid) process.exitCode = 1;
      } catch {
        process.exitCode = 1;
      }
      if (process.connected) process.disconnect();
    });
    if (child.pid) child.send(config, (error) => { if (error) stop(); });
  });
}
