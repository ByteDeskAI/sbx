import type { DataObject } from '../compose/yaml.ts';

export type Transport = 'state' | 'exec' | 'static' | 'hybrid';
interface ExecConfig {
  readonly command: string;
  readonly args?: readonly string[];
  readonly timeoutMs?: number;
}
interface StateConfig {
  readonly registryFile: string;
  readonly harnessesDir?: string;
  readonly maxStalenessMs?: number;
}
export interface Transports {
  readonly exec?: ExecConfig;
  readonly static?: DataObject;
  readonly state?: StateConfig;
}
export interface Descriptor extends Transports {
  readonly id: string;
  readonly contract: string;
  readonly contractVersion?: string;
  readonly enabled?: boolean;
  readonly priority?: number;
  readonly features?: readonly string[];
  readonly transport?: Transport;
  readonly transports?: Transports;
  readonly opRouting?: Readonly<Record<string, readonly Transport[]>>;
}

function strings(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
}
function route(value: unknown): value is Transport {
  return value === 'state' || value === 'exec' || value === 'static' || value === 'hybrid';
}
function transports(value: unknown): value is Transports {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if ('exec' in value) {
    const exec = value.exec;
    if (!exec || typeof exec !== 'object' || !('command' in exec) || typeof exec.command !== 'string' ||
        ('args' in exec && !strings(exec.args)) ||
        ('timeoutMs' in exec && !Number.isFinite(exec.timeoutMs))) return false;
  }
  if ('state' in value) {
    const state = value.state;
    if (!state || typeof state !== 'object' || !('registryFile' in state) || typeof state.registryFile !== 'string' ||
        ('harnessesDir' in state && typeof state.harnessesDir !== 'string') ||
        ('maxStalenessMs' in state && !Number.isFinite(state.maxStalenessMs))) return false;
  }
  return !('static' in value) || (!!value.static && typeof value.static === 'object' && !Array.isArray(value.static));
}

export function registered(value: unknown, contract: string): value is Descriptor {
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' || !value.id ||
      !('contract' in value) || value.contract !== contract || !transports(value) ||
      ('transports' in value && !transports(value.transports)) ||
      ('contractVersion' in value && typeof value.contractVersion !== 'string') ||
      ('enabled' in value && typeof value.enabled !== 'boolean') ||
      ('priority' in value && !Number.isFinite(value.priority)) ||
      ('features' in value && !strings(value.features)) ||
      ('transport' in value && !route(value.transport))) return false;
  if (!('opRouting' in value)) return true;
  const routing = value.opRouting;
  return !!routing && typeof routing === 'object' && !Array.isArray(routing) &&
    Object.values(routing).every((entry: unknown) => Array.isArray(entry) && entry.every(route));
}
