import type { SourceLocation } from '../errors.ts';
import type { ProcessHandle } from '../run/processes.ts';

export interface Reference { kind?: 'reference'; phase: string; target?: string | undefined }
export type Address = (Reference & { kind: 'reference' }) | { kind: 'template'; parts: (Reference | string)[] };
export type Value = Address | string | { kind: 'literal'; value: string };
interface Base { id: string; location: SourceLocation; runner?: string }
export interface CommandCheck extends Base { argv: Value[]; environment: Record<string, Value> }
export interface HttpCheck extends Base { url: Address; method?: string; status?: number; bodyIncludes?: string }
export type Check = CommandCheck | HttpCheck;
interface Workload extends Base { cwd: string; environment: { key: string; value: Value; location: SourceLocation }[] }
export interface CheckResult {
  code?: string;
  exitCode?: number | null;
  actualStatus?: number;
  expectedStatus?: number;
}
interface Endpoint {
  origin: string;
  port: number;
  ca?: string;
  current?(): boolean;
  failure?(): string | undefined;
}
export interface CheckHost {
  values: {
    value(value: Address, check: HttpCheck, location: SourceLocation): string;
    argv(values: Value[], workload: Workload): string[];
  };
  workloads: ReadonlyMap<string, { run: string }>;
  run: { id: string; generation: string };
  signal: AbortSignal;
  timeoutMs: number;
  target(reference: Reference): Endpoint | undefined | Promise<Endpoint | undefined>;
  endpoint(id: string): Promise<Endpoint | undefined>;
  start(workload: Workload, argv: string[]): Promise<ProcessHandle>;
  wait(child: ProcessHandle): Promise<{ code: number | null } | undefined>;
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
