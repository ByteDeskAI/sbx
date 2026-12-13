import { launch, type GuardReply } from './child-protocol.ts';
import { spawn } from 'node:child_process';

// The supervisor forks this guard as the leader of its own Unix session. Only
// the guard signals the group, while it is itself still a member and leader.
let stopping = false;
let started = false;
function signalGroup(signal: NodeJS.Signals) {
  // The group ID is the detached guard's own live PID.
  try {
    process.kill(-process.pid, signal);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error;
    process.exit(1);
  }
}

function stop() {
  if (stopping) return;
  stopping = true;
  signalGroup('SIGTERM');
  setTimeout(() => {
    const kill = () => signalGroup('SIGKILL');
    if (process.connected && process.send) process.send({ draining: true }, kill);
    else kill();
  }, 100);
}
function send(message: GuardReply) {
  if (process.connected && process.send) process.send(message, () => {});
}

if (process.send) {
  process.on('SIGTERM', stop);
  process.on('disconnect', stop);
  process.on('message', (message: unknown) => {
    if (!launch(message)) return stop();
    const { executable, args, cwd, env } = message;
    if (stopping || started) return;
    started = true;
    const child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'inherit', 'inherit'] });
    child.once('spawn', () => { if (child.pid) send({ pid: child.pid }); });
    child.once('error', () => {
      send({ spawnFailed: true });
      stop();
    });
    child.once('exit', (code, signal) => {
      send({ code, signal });
      stop();
    });
  });
}
