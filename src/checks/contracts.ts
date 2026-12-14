import type { SourceLocation } from '../errors.ts';
import type { ProcessHandle } from '../run/processes.ts';

import type { Reference, Value, PlannedCheck } from '../plan/contracts.ts';
export type { Reference, Value };
export type Address = Value;
export type CommandCheck = PlannedCheck & {argv: Value[]};
export type HttpCheck = PlannedCheck & {url: Value};
export type Check = PlannedCheck;
interface Workload { id: string; location: SourceLocation; cwd: string; environment: { key: string; value: Value; location: SourceLocation }[] }
export interface CheckResult {
  code?: string;
  exitCode?: number | null;
  actualStatus?: number;
  expectedStatus?: number;
}
interface Endpoint {
  origin?: string;
  port: number;
  ca?: string | undefined;
  current?(): boolean;
  failure?(): string | undefined;
}
export interface CheckHost {
  values: {
    value(value: Address, check: HttpCheck, location: SourceLocation): string;
    argv(values: Value[], workload: Workload): string[];
  };
  workloads: ReadonlyMap<string, { run: string | undefined }>;
  run: { id: string; generation: string };
  signal: AbortSignal;
  timeoutMs: number;
  target(reference: Reference): Endpoint | undefined | Promise<Endpoint | undefined>;
  endpoint(id: string): Promise<Endpoint | undefined>;
  start(workload: Workload, argv: string[]): Promise<ProcessHandle>;
  wait(child: ProcessHandle): Promise<{ code: number | null } | null>;
}
export interface CheckRunner {
  type: string;
  run(check: Check, host: CheckHost): Promise<CheckResult>;
}
export interface Summary {
  version: 1;
  id: string;
  generation: string;
  checks: (CheckResult & { id: string; kind: 'argv' | 'http'; status: 'passed' | 'failed'; location?: SourceLocation })[];
}
