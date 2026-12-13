import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface LineLimits {
  readonly messageBytes: number;
  readonly outputBytes: number;
  readonly stderrBytes: number;
  readonly shutdownMs: number;
}
interface Exit { readonly exitCode: number | null; readonly signal: NodeJS.Signals | null }
interface LineOptions {
  readonly prefix: string;
  readonly limits: LineLimits;
  error(code: string, message: string, details?: Exit): Error;
  receive(message: unknown): void;
  ended?(error: Error): void;
}
export interface CloseResult { readonly clean: boolean }
type RpcMessage = { readonly method: string; readonly id?: number; readonly params?: unknown }
  | { readonly id: number | string; readonly result: unknown }
  | { readonly id: number | string; readonly error: { readonly code: number; readonly message: string } };
interface LineSession {
  readonly home: string;
  readonly pid: number | undefined;
  end(reason: Error): void;
  close(farewell?: RpcMessage): Promise<CloseResult>;
  failure(): Error | undefined;
  open(): boolean;
  send(message: RpcMessage): boolean;
  stderr(): string;
}

const decoder = new TextDecoder('utf-8', { fatal: true });
export const line = (message: RpcMessage): string => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n';
const within = (promise: Promise<unknown>, ms: number) => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]).finally(() => clearTimeout(timer));
};

/**
 * Starts a program that speaks lines of JSON on its stdio. The plug-in host and the agent gateway
 * both run their child through here, so one place keeps the process rules.
 *
 * The child gets no shell, a fixed environment, an empty private working directory and its own
 * process group. Each line it writes is parsed and handed to `receive`. Its stderr is kept in a
 * bounded buffer and never parsed. Too much output, a line that is not JSON, an early exit or a
 * call to `end` stops the session and kills the whole group.
 *
 * `error(suffix, message, details)` builds the caller's own coded error. The suffixes used here
 * are LIMIT, PROTOCOL, START and EXITED. `ended(reason)` runs once, when the session fails.
 *
 */
export async function startLines(executable: string, args: readonly string[],
  { prefix, limits, error, receive, ended }: LineOptions): Promise<LineSession> {
  // Not the repo and not the program's directory: the child is handed data, never a place to look.
  const home = await mkdtemp(join(tmpdir(), prefix));
  const child = spawn(executable, args, {
    cwd: home, env: { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: home, LANG: 'C' },
    detached: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const tooLarge = () => error('LIMIT', `sent a message larger than ${limits.messageBytes} bytes.`);
  const kept: Buffer[] = [];
  let keptBytes = 0;
  let outputBytes = 0;
  let partial: Buffer[] = [];
  let partialBytes = 0;
  let failure: Error | undefined;
  let gone = false;
  let closing: Promise<CloseResult> | undefined;
  const exited = Promise.withResolvers<void>();
  const closed = new Promise((resolve) => child.once('close', resolve));

  // The child leads its own group, so this reaches anything it started as well.
  function killGroup() {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (cause) {
      // macOS answers EPERM when only a zombie is left in the group.
      if (!(cause instanceof Error && 'code' in cause && (cause.code === 'ESRCH' || cause.code === 'EPERM'))) throw cause;
    }
  }

  function end(reason: Error) {
    if (failure) return;
    failure = reason;
    killGroup();
    ended?.(reason);
  }

  function take(bytes: Buffer) {
    let message: unknown;
    try {
      message = JSON.parse(decoder.decode(bytes));
    } catch {
      return end(error('PROTOCOL', 'sent a line that is not JSON.'));
    }
    try {
      receive(message);
    } catch {
      // A message shaped to break its reader ends the session, never the process.
      end(error('PROTOCOL', 'sent a message that could not be read.'));
    }
  }

  child.stdout.on('data', (chunk: Buffer) => {
    if (failure || closing) return;
    outputBytes += chunk.length;
    if (outputBytes > limits.outputBytes) return end(error('LIMIT', `wrote more than ${limits.outputBytes} bytes.`));
    let start = 0;
    for (let stop = chunk.indexOf(10); stop !== -1 && !failure; stop = chunk.indexOf(10, start)) {
      const bytes = Buffer.concat([...partial, chunk.subarray(start, stop)]);
      partial = [];
      partialBytes = 0;
      start = stop + 1;
      if (bytes.length > limits.messageBytes) end(tooLarge());
      else take(bytes);
    }
    if (failure || start === chunk.length) return;
    partial.push(chunk.subarray(start));
    partialBytes += chunk.length - start;
    if (partialBytes > limits.messageBytes) end(tooLarge());
  });
  child.stderr.on('data', (chunk: Buffer) => {
    if (keptBytes < limits.stderrBytes) kept.push(chunk.subarray(0, limits.stderrBytes - keptBytes));
    keptBytes += chunk.length;
  });
  // A write to a child that already left fails here. Its exit is reported instead.
  child.stdin.on('error', () => {});
  child.once('error', () => {
    gone = true;
    end(error('START', 'could not be started.'));
    exited.resolve();
  });
  child.once('exit', (code, exitSignal) => {
    gone = true;
    killGroup();
    if (!closing) end(error('EXITED', 'exited before the core closed it.', { exitCode: code, signal: exitSignal }));
    exited.resolve();
  });

  // Orderly first: an optional last message and the end of stdin. Then the group is killed whether
  // or not the child left, and the private directory is removed.
  function close(farewell?: RpcMessage): Promise<CloseResult> {
    closing ??= (async () => {
      if (!failure && !gone) {
        child.stdin.end(farewell === undefined ? undefined : line(farewell));
        await within(exited.promise, limits.shutdownMs);
      }
      const clean = gone && !failure;
      if (!gone) killGroup();
      child.stdin.destroy();
      // A descendant that left the group can hold the pipes open. Do not wait for it.
      await within(closed, limits.shutdownMs);
      child.stdout.destroy();
      child.stderr.destroy();
      await rm(home, { recursive: true, force: true });
      return { clean };
    })();
    return closing;
  }

  return {
    home, pid: child.pid, end, close,
    failure: () => failure,
    open: () => !failure && !closing,
    send: (message) => child.stdin.write(line(message)),
    stderr: () => Buffer.concat(kept).toString('utf8'),
  };
}
