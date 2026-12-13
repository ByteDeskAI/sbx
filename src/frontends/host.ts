import type { Command } from './contracts.ts';
import { spawn } from 'node:child_process';
import { DiscoveryError } from '../errors.ts';

const maxStderr = 4096;
// Keeps line breaks and drops the control bytes a terminal would act on.
const printable = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '').replace(/[^\n\t\x20-\x7e -￿]/g, '').trim();

/**
 * Runs one evaluator and returns what it wrote to stdout. The child gets no shell, no stdin, only
 * the environment given here, and its own process group, which is killed when a limit is hit.
 * @returns {Promise<string>}
 */
export async function runTool({ type, tool, args, cwd, env = {}, maxBytes, timeoutMs = 20_000, signal, location }: Command): Promise<string> {
  signal?.throwIfAborted();
  const done = Promise.withResolvers<string>();
  const child = spawn(tool, args, { cwd, env, detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout: Buffer[] = [];
  let size = 0;
  let stderr = Buffer.alloc(0);
  let failure: unknown;
  let exited = child.pid === undefined;
  const stop = (error: unknown) => {
    failure ??= error;
    if (exited || child.pid === undefined) {
      // The evaluator is gone but something still holds its pipes. Stop waiting for it.
      child.stdout.destroy();
      child.stderr.destroy();
      return;
    }
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') child.kill('SIGKILL');
    }
  };
  const fail = (code: string, message: string) => new DiscoveryError(code, message, location);
  const timer = setTimeout(() => stop(fail('FRONTEND_TIMEOUT',
    `The ${type} evaluator did not finish within ${timeoutMs} ms.`)), timeoutMs);
  const cancel = () => stop(signal?.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxBytes) stop(fail('FRONTEND_OUTPUT', `The ${type} evaluator wrote more than ${maxBytes} bytes.`));
    else stdout.push(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderr.length < maxStderr) stderr = Buffer.concat([stderr, chunk]).subarray(0, maxStderr);
  });
  child.once('error', () => {
    exited = true;
    done.reject(failure ?? fail('FRONTEND_UNAVAILABLE', `The ${type} evaluator could not be started.`));
  });
  child.once('exit', () => { exited = true; });
  child.once('close', (code, killed) => {
    if (failure) return done.reject(failure);
    if (code !== 0) {
      const detail = printable(stderr.toString('utf8'));
      const error = fail('FRONTEND_FAILED',
        `The ${type} evaluator failed with ${killed ? `signal ${killed}` : `exit code ${code}`}.${detail && '\n' + detail}`);
      Object.assign(error, {exitCode: code ?? undefined});
      return done.reject(error);
    }
    try {
      done.resolve(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(stdout)));
    } catch {
      done.reject(fail('FRONTEND_OUTPUT', `The ${type} evaluator did not write UTF-8 text.`));
    }
  });
  try {
    return await done.promise;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}
