import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { enforceCommandPolicy } from '../../spi/contracts.js';
import { RunError } from '../errors.js';
import { redactLogStream } from '../logs.js';

export async function startProcess(ctx, workload, phase, args, settings, optionSignal) {
  const { root, paths, values, home, tmp, run, privateLogs, log, processes, passwords, options } = ctx;
  const cwd = join(root, workload.cwd);
  const path = paths.get(phase + ':' + workload.id);
  if (await realpath(cwd) !== cwd || await realpath(path) !== path) {
    throw new RunError('PROCESS_PATH_CHANGED', 'The approved executable or working directory changed.', { step: workload.id });
  }
  await enforceCommandPolicy({
    executable: path,
    args: args.slice(1),
    cwd,
    root,
    machine: options?.machine,
    step: workload.id,
    signal: optionSignal,
  });
  const env = {
    ...values.environment(workload), HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    SBX_RUN_ID: run.id, ...settings,
  };
  const capture = phase === 'certificateProvider' || phase === 'check' || privateLogs.has(workload.id) ? () => {} : log.append;
  return processes.start(run, { executable: path, args: args.slice(1), cwd, env }, capture, optionSignal,
    capture === log.append && passwords.length ? (append) => redactLogStream(append, passwords) : undefined);
}

export async function retire(ctx, handle) {
  const { processes, run } = ctx;
  await processes.stop(handle);
  await run.retireProcess(handle.identity);
  await processes.forget(handle, run.workPath);
}

export async function waitCommand(ctx, handle, duration, optionSignal) {
  const deadline = AbortSignal.timeout(duration);
  const stop = AbortSignal.any([optionSignal, deadline]);
  const interrupted = Promise.withResolvers();
  const abort = () => interrupted.resolve(null);
  stop.addEventListener('abort', abort, { once: true });
  if (stop.aborted) abort();
  try {
    const result = await Promise.race([handle.exit, interrupted.promise]);
    optionSignal.throwIfAborted();
    return result;
  } finally {
    stop.removeEventListener('abort', abort);
    await retire(ctx, handle);
  }
}
