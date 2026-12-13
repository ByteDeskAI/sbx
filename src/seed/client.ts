import type { Data } from '../compose/yaml.ts';

export interface ExecutionOutput { code: number; stdout: string; stderr: string }
interface ExecutionOptions { timeoutMs: number; signal: AbortSignal }
export type Execute = (argv: string[], options: ExecutionOptions) => Promise<ExecutionOutput>;
type Build = (remaining: number) => string[] | Promise<string[]>;
interface BoundedClient {
  run(build: Build): Promise<ExecutionOutput>;
  late(): RunError;
}
interface Dialect<T> {
  client: string;
  argv(sql: string, remaining: number): string[];
  reply(output: ExecutionOutput, late: () => RunError): T;
}
type Statement<T> = (sql: string) => Promise<T>;
import { performance } from 'node:perf_hooks';
import { RunError } from '../run/errors.ts';
import { GenerationError } from './generate.ts';

export const maxStatement = 96 * 1024; // One argv element must also fit the Linux exec limit.
const defaultJobMs = 120_000;
const maxJobMs = 600_000;

export function sqlText(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) throw new GenerationError('SEED_INVALID_VALUE');
  return value;
}

// The generator writes timestamps as 2001-01-01T10:00:00.000 with an optional Z. Both dialects here
// store the plain form in UTC.
export const plainTimestamp = (text: string): string =>
  text.replace(/^(\d{4}-\d\d-\d\d)T(\d\d:\d\d:\d\d(?:\.\d+)?)Z?$/, '$1 $2');

// Each reply line is one JSON array. JSON escapes line breaks, so a value cannot add a line.
export function replyRows(stdout: string, label: string): Data[][] {
  try {
    const rows: unknown[] = stdout.split('\n').filter(Boolean).map((line): unknown => JSON.parse(line));
    if (rows.every((row): row is Data[] => Array.isArray(row))) return rows;
  } catch { /* Reported below. */ }
  throw new RunError('SEED_RESPONSE', `${label} did not return the expected seed response.`);
}

// The deadline and the cancellation that every seed command shares. `run(build)` asks `build` for the
// argv once the time left is known, runs it through the core's `execute`, and returns the result.
export function boundedExecute(client: string, execute: Execute, signal: AbortSignal, timeoutMs?: number): BoundedClient {
  const budget = Math.min(timeoutMs ?? defaultJobMs, maxJobMs);
  const deadline = performance.now() + budget;
  const attempt = AbortSignal.any([signal, AbortSignal.timeout(budget)]);
  const late = () => new RunError('JOB_TIMEOUT', 'The seed job exceeded its deadline.');
  const run = async (build: Build): Promise<ExecutionOutput> => {
    signal.throwIfAborted();
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) throw late();
    const argv = await build(remaining);
    let result;
    try {
      result = await execute(argv, { timeoutMs: remaining, signal: attempt });
    } catch (error) {
      signal.throwIfAborted();
      if (attempt.aborted) throw late();
      if (error instanceof Error && 'code' in error && error.code === 'ENGINE_EXEC_START') {
        throw new RunError('SEED_CLIENT_UNAVAILABLE', `Could not start ${client} in the owned image.`);
      }
      throw error;
    }
    signal.throwIfAborted();
    if (attempt.aborted) throw late();
    if ([126, 127].includes(result.code)) {
      throw new RunError('SEED_CLIENT_UNAVAILABLE', `The owned image needs a usable ${client} executable.`);
    }
    return result;
  };
  return { run, late };
}

// The statement limit that every command-line client shares. A dialect gives the argv for one
// statement and reads the reply, or throws for a failed command.
export function commandClient<T>({ client, argv, reply }: Dialect<T>, execute: Execute, signal: AbortSignal, timeoutMs?: number): Statement<T> {
  const { run, late } = boundedExecute(client, execute, signal, timeoutMs);
  return async (sql) => reply(await run((remaining) => {
    if (Buffer.byteLength(sql) > maxStatement) throw new GenerationError('SEED_STATEMENT_LIMIT');
    return argv(sqlText(sql), remaining);
  }), late);
}
