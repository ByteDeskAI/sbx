import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readText } from '../files.js';
import { RunError } from './errors.ts';
import { validId } from './store.js';

const monitor = fileURLToPath(new URL('./child-monitor.js', import.meta.url));
const receiptPath = (directory, token) => join(directory, 'drain-' + token);

function requestStop(handle) {
  const { child } = handle;
  if (handle.closed || !child.connected) return;
  child.send({ stop: true }, (error) => {
    if (error && !handle.closed) child.kill('SIGTERM');
  });
}

export function processAdapter() {
  const children = new Map();
  return {
    async inspect(pid, identity, directory) {
      const handle = children.get(pid);
      if (handle && !handle.closed) return { ...handle.identity, handle };
      if (handle?.proven) return null;
      // A different command may verify the drain receipt. A raw PID never
      // gives it permission to signal anything.
      if (!directory || !validId(identity?.start)) return undefined;
      const receipt = receiptPath(directory, identity.start);
      try {
        const info = await lstat(receipt);
        if (info.isFile() && info.nlink === 1 && info.uid === process.getuid() && (info.mode & 0o777) === 0o600 &&
            await readText(receipt, 128) === pid + ' ' + identity.start) return null;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      return undefined;
    },
    async stop(handle) {
      if (children.get(handle.identity.pid) !== handle) throw new TypeError('Invalid process handle.');
      requestStop(handle);
      await handle.drained;
      if (!handle.proven) throw new RunError('PROCESS_UNAVAILABLE', 'The process group drain could not be verified.');
    },
    async forget(handle, directory) {
      if (children.get(handle.identity.pid) === handle && handle.proven) {
        children.delete(handle.identity.pid);
        await rm(receiptPath(directory, handle.identity.start), { force: true }).catch(() => {});
      }
    },
    async start(run, config, log, signal, filter) {
      signal.throwIfAborted();
      const child = fork(monitor, [], {
        detached: true, env: {}, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      const handle = { child, identity: { pid: child.pid, start: randomUUID() }, closed: false };
      const exited = Promise.withResolvers();
      const started = Promise.withResolvers();
      handle.exit = exited.promise;
      handle.drained = new Promise((resolve) => {
        child.once('close', (code, signal) => {
          handle.closed = true;
          handle.proven = code === 0 && signal === null;
          handle.result ??= { spawnFailed: true };
          exited.resolve(handle.result);
          started.resolve(false);
          resolve();
        });
      });
      for (const stream of [child.stdout, child.stderr]) {
        const capture = filter ? filter(log) : log;
        stream.on('data', capture);
        if (capture.flush) stream.once('end', capture.flush);
      }
      child.on('error', () => started.resolve(false));
      child.on('message', ({ pid, guard, ...result }) => {
        if (pid) {
          handle.pid = pid;
          handle.guard = guard;
          started.resolve(true);
        } else {
          handle.result = result;
          exited.resolve(result);
          started.resolve(false);
        }
      });
      if (!child.pid) {
        await handle.drained;
        throw new RunError('PROCESS_START', 'Could not start the native process guard.');
      }
      children.set(child.pid, handle);
      let recorded = false;
      const cancel = () => requestStop(handle);
      signal.addEventListener('abort', cancel, { once: true });
      try {
        await run.recordProcess(handle.identity);
        recorded = true;
        signal.throwIfAborted();
        const token = handle.identity.start;
        child.send({ ...config, token, receipt: receiptPath(run.workPath, token) }, (error) => { if (error) cancel(); });
        if (!await started.promise) throw new RunError('PROCESS_START', 'Could not launch the approved native command.');
        return handle;
      } catch (error) {
        await this.stop(handle);
        if (recorded) await run.retireProcess(handle.identity);
        await this.forget(handle, run.workPath);
        throw error;
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
  };
}
