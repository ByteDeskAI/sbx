import { extname, join } from 'node:path';

export interface Launch {
  executable: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
}
interface Monitored extends Launch { token: string; receipt: string }
interface Started { pid: number }
interface Draining { draining: true }
export type Result = { spawnFailed: true } | { code: number | null; signal: string | null };
export type GuardReply = Started | Draining | Result;
export type MonitorReply = (Started & { guard: number }) | Result;

// tsc rewrites imports, but fork takes a filesystem path. Both children are emitted
// alongside this module with the same extension in the staged package.
export function childEntry(name: 'child-monitor' | 'child-guard'): string {
  return join(import.meta.dirname, name + extname(import.meta.filename));
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
}

export function launch(value: unknown): value is Launch {
  return value !== null && typeof value === 'object' && !('stop' in value) &&
    'executable' in value && typeof value.executable === 'string' &&
    'args' in value && strings(value.args) && (!('cwd' in value) || typeof value.cwd === 'string') &&
    'env' in value && value.env !== null && typeof value.env === 'object' && !Array.isArray(value.env) &&
    Object.values(value.env).every((item: unknown) => typeof item === 'string');
}

export function monitored(value: unknown): value is Monitored {
  return launch(value) && 'receipt' in value && typeof value.receipt === 'string' &&
    'token' in value && typeof value.token === 'string';
}

function pid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function guardReply(value: unknown): value is GuardReply {
  if (!value || typeof value !== 'object') return false;
  if ('draining' in value) return value.draining === true;
  if ('pid' in value) return pid(value.pid);
  if ('spawnFailed' in value) return value.spawnFailed === true;
  return 'code' in value && (value.code === null || Number.isInteger(value.code)) &&
    'signal' in value && (value.signal === null || typeof value.signal === 'string');
}

export function monitorReply(value: unknown): value is MonitorReply {
  return guardReply(value) && !('draining' in value) &&
    (!('pid' in value) || ('guard' in value && pid(value.guard)));
}
