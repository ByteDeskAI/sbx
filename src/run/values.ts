import type { SourceLocation } from '../errors.ts';
import type { Generated, Plan, Reference, Value, Workload } from '../plan/contracts.ts';
import type { Scalar } from '../plan/overlay.ts';
import type { RunSecrets, Login } from '../secrets/index.ts';
import type { Exports } from './exports.ts';
export interface Address { host: string; port: number; origin?: string | undefined }
type Datum = Value | Generated;
export interface Consumer {
  id: string; location: SourceLocation; cwd?: string;
  environment: {key: string; location: SourceLocation; value?: Datum; action?: string}[];
}
export interface Values {
  value(data: Datum | undefined, caller: Consumer | undefined, location: SourceLocation): Scalar;
  identities: Record<string, Login>;
  secrets: string[];
  argv(argv: Value[] | undefined, workload: Consumer): string[] | undefined;
  environment(workload: Consumer): Record<string, string>;
}
function required<T>(value: T | undefined, location: SourceLocation): T {
  if (value === undefined) throw new RunError('RESOURCE_MISSING', 'A required run value is unavailable.', { location });
  return value;
}
function address(endpoint: Address, field: string, location: SourceLocation): Scalar {
  if (field === 'host') return endpoint.host;
  if (field === 'origin') return required(endpoint.origin, location);
  if (field === 'port' || field === 'hostPort') return endpoint.port;
  throw new RunError('RESOURCE_MISSING', 'A required run value is unavailable.', {location});
}
import { join } from 'node:path';
import { DiscoveryError } from '../errors.ts';
import { secretSource } from '../secrets/index.ts';
import { RunError } from './errors.ts';

export function unsupported(message: string, location?: SourceLocation): never {
  throw new DiscoveryError('RUN_UNSUPPORTED', message, location);
}

export function references(data: Datum | string | undefined): Reference[] {
  if (typeof data === 'string') return [];
  if (data?.kind === 'reference') return [data];
  return data?.kind === 'template' ? data.parts.filter((part) => typeof part !== 'string') : [];
}

// `secrets` is one opened secret source. It makes every generated value and test login of the run.
interface ValuePlan extends Pick<Plan, 'identities' | 'inputs'> { inventory: {tree: {root: string}} }
type ValueWorkload = Pick<Workload, 'id' | 'location' | 'environment' | 'ports' | 'outputValues'> &
  Partial<Pick<Workload, 'argvData' | 'probe' | 'cwd'>>;
export function runtimeValues(plan: ValuePlan, workloads: ReadonlyMap<string, ValueWorkload>, endpoints: ReadonlyMap<string, readonly Address[]>,
  listeners: ReadonlyMap<string, Address> = new Map(), fixtures: ReadonlyMap<string, Exports> = new Map(),
  secrets: RunSecrets = secretSource().open(), resolvedSecrets: ReadonlyMap<string, string> = new Map()): Values {
  // `${generated.<name>}`: one value for each name, shared by every workload that refers to it.
  const named = (name: string) => secrets.value({ id: 'generated:' + name, bytes: 24, encoding: 'hex' });
  const sensitive = new Set<string>();
  for (const val of resolvedSecrets.values()) {
    if (val) sensitive.add(val);
  }
  const note = (data: Datum | string | undefined) => references(data).filter(({ phase }) => phase === 'generated')
    .forEach(({ field }) => sensitive.add(named(field)));
  for (const { environment = [], argvData = [], probe } of workloads.values()) {
    [...environment.map(({ value }) => value), ...argvData, ...probe && 'argv' in probe ? probe.argv ?? [] : []].forEach(note);
  }
  const identities = Object.fromEntries((plan.identities ?? []).map((id) => [id, secrets.login(id)]));
  const string = (setting: Scalar, location: SourceLocation) => {
    if (String(setting).includes('\0')) unsupported('Runtime values cannot contain a NUL byte.', location);
    return String(setting);
  };
  function value(input: Datum | undefined, caller: Consumer | undefined, location: SourceLocation): Scalar {
    const data = required(input, location);
    if (data.kind === 'literal') return data.value;
    if (data.kind === 'generated') return secrets.value(data);
    if (data.kind === 'template') {
      return data.parts.map((part) => typeof part === 'string' ? part : reference(part, caller, location)).join('');
    }
    return reference(data, caller, location);
  }
  function reference(data: Reference, caller: Consumer | undefined, location: SourceLocation): Scalar {
    const workload = data.target ? workloads.get(data.target) : undefined;
    if (data.phase === 'identity' && (data.field === 'username' || data.field === 'email' || data.field === 'password')) {
      return required(identities[required(data.target, location)], location)[data.field];
    }
    if (data.phase === 'generated') return named(data.field);
    if (data.phase === 'secret') {
      if (!resolvedSecrets.has(data.field)) {
        throw new RunError('SECRET_MISSING', `Secret "${data.field}" was not resolved.`);
      }
      return required(resolvedSecrets.get(data.field), location);
    }
    if (data.phase === 'input') {
      const input = required(plan.inputs[data.field], location);
      const selected = required(input.value !== undefined ? input.value : input.default, location);
      return input.type === 'file' && typeof selected === 'string' ? join(plan.inventory.tree.root, selected) : selected;
    }
    if (data.phase === 'output') {
      const output = required(workload?.outputValues?.[data.field], location);
      return value(output.value, workload, output.location);
    }
    if (data.phase === 'environment') {
      const row = required(caller?.environment.find(({ key }) => key === data.field), location);
      return value(row.value, caller, row.location);
    }
    if (data.phase === 'listener') {
      const listener = listeners.get(required(data.target, location));
      if (listener) return address(listener, data.field, location);
    }
    if (data.phase === 'fixture') {
      const exports = fixtures.get(required(caller, location).id);
      if (exports && Object.hasOwn(exports, data.field)) return required(exports[data.field], location);
    }
    if (data.phase === 'containerEndpoint' && workload) {
      if (data.field === 'host') return workload.id;
      const [port] = data.field === 'origin' ? workload.ports.filter(({ protocol }) => protocol === 'tcp') : workload.ports;
      if (!port || typeof port.target !== 'number') throw new RunError('RESOURCE_MISSING', 'A required run value is unavailable.', {location});
      if (data.field === 'port') return port.target;
      if (data.field === 'origin') return `${port.appProtocol}://${workload.id}:${port.target}`;
    }
    if (data.phase === 'hostEndpoint') {
      const choices = endpoints.get(required(data.target, location)) ?? [];
      const [endpoint] = data.field === 'origin' ? choices.filter(({ origin }) => origin) : choices;
      if (endpoint) return address(endpoint, data.field, location);
    }
    throw new RunError('RESOURCE_MISSING', 'A required run value is unavailable.', { location });
  }
  return {
    value, identities, secrets: [...sensitive],
    argv: (argv, workload) => argv?.map((arg) => string(value(arg, workload, workload.location), workload.location)),
    environment: (workload) => Object.fromEntries(workload.environment.filter(({ action }) => action !== 'drop')
      .map(({ key, value: data, location }) => [key, string(value(data, workload, location), location)])),
  };
}
