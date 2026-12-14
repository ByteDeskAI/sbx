import type { Data } from '../compose/yaml.ts';
import type { Compiled, Generated, Listener, Plan, PlannedCheck, PlannedJob, PlannedRoute,
  ResolvedInput, SourceRow, Value, Workload } from './contracts.ts';
import { entries } from './config.ts';

type Path = (string | number)[];
type Item = Value | Generated;
interface Visitor {
  workload?(row: Workload): void;
  input?(row: ResolvedInput, id: string): void;
  listener?(row: Listener): void;
  route?(row: PlannedRoute): void;
  check?(row: PlannedCheck): void;
  job?(row: PlannedJob): void;
  identity?(name: string): void;
  value?(item: Item, at: Path): Item | void;
  raw?(item: Data, at: Path): string | void;
}

// Entity observers receive the original rows. Replacements apply only to the returned copy.
// Capabilities repeat parts of the plan, so traverse them independently even when the original
// shares a listener, job or probe with its capability scope.
export function walkPlan(plan: Plan, visitor?: Visitor): Plan;
export function walkPlan(plan: Compiled, visitor?: Visitor): Compiled;
export function walkPlan(plan: Compiled | Plan, visitor: Visitor = {}): Compiled | Plan {
  const value = (item: Value, ...at: Path): Value => {
    const replacement = visitor.value?.(item, at);
    if (replacement?.kind === 'generated') throw new TypeError('Only environment decisions support generation.');
    return replacement ?? item;
  };
  function raw<T extends Data>(item: T, ...at: Path): T | string {
    return visitor.raw?.(item, at) ?? item;
  }
  function command(args: string[] | Value[], ...at: Path): void {
    args.forEach((part, i) => {
      args[i] = typeof part === 'string' ? raw(part, ...at, i) : value(part, ...at, i);
    });
  }
  function deep(item: Data, ...at: Path): Data {
    if (Array.isArray(item)) return item.map((part, i) => deep(part, ...at, i));
    if (item && typeof item === 'object') {
      return Object.fromEntries(entries(item).map(([key, part]) => [key, deep(part, ...at, key)]));
    }
    return raw(item, ...at);
  }
  function endpoint(item: Workload['endpoint'] | Listener, ...at: Path): void {
    if (item && typeof item.port === 'object') item.port = value(item.port, ...at, 'port');
  }
  function probe(item: Workload['probe'] | SourceRow['health'], ...at: Path): void {
    if (!item) return;
    if ('test' in item) {
      if (typeof item.test === 'string') item.test = raw(item.test, ...at, 'test');
      else if (item.test) command(item.test, ...at, 'test');
    }
    if ('argv' in item && item.argv) command(item.argv, ...at, 'argv');
    if ('url' in item && typeof item.url === 'object') item.url = value(item.url, ...at, 'url');
  }
  function listener(item: Listener, ...at: Path): void {
    endpoint(item, ...at);
    if (item.tls !== 'off' && item.tls.provider) command(item.tls.provider.argv, ...at, 'tls', 'provider', 'argv');
  }
  function job(item: PlannedJob, ...at: Path): void {
    for (const [name, rule] of entries(item.seed?.tables)) {
      if (rule.skip !== undefined) rule.skip = raw(rule.skip, ...at, 'seed', 'tables', name);
    }
  }
  function commands(item: Pick<Workload, 'argv' | 'entrypoint'>, at: Path): void {
    if (typeof item.argv === 'string') item.argv = raw(item.argv, ...at, 'argv');
    else if (item.argv) command(item.argv, ...at, 'argv');
    if (typeof item.entrypoint === 'string') item.entrypoint = raw(item.entrypoint, ...at, 'entrypoint');
    else if (item.entrypoint) command(item.entrypoint, ...at, 'entrypoint');
  }

  const copy = structuredClone(plan);
  copy.workloads = plan.workloads.map((source) => {
    visitor.workload?.(source);
    const item = structuredClone(source);
    const at = ['workloads', item.id];
    commands(item, at);
    if (item.argvData) command(item.argvData, ...at, 'argvData');
    endpoint(item.endpoint, ...at, 'endpoint');
    probe(item.probe, ...at, 'probe');
    for (const row of item.environment) {
      if (row.value) row.value = visitor.value?.(row.value, [...at, 'environment', row.key]) ?? row.value;
    }
    for (const [key, spec] of entries(item.outputs)) spec.from = raw(spec.from, ...at, 'outputs', key, 'from');
    for (const [key, output] of entries(item.outputValues)) {
      const result = value(output.value, ...at, 'outputValues', key);
      if (result.kind !== 'reference') throw new TypeError('Output must remain a reference.');
      output.value = result;
    }
    for (const [engine, options] of entries(item.engineOptions)) {
      for (const [key, part] of entries(options)) options[key] = deep(part, ...at, 'engineOptions', engine, key);
    }
    return item;
  });
  for (const [id, source] of entries(plan.inputs)) {
    visitor.input?.(source, id);
    const item = copy.inputs[id];
    if (!item) continue;
    if (item.default !== undefined) item.default = raw(item.default, 'inputs', id, 'default');
    if (item.value !== undefined) item.value = raw(item.value, 'inputs', id, 'value');
    item.values = item.values.map((part, i) => raw(part, 'inputs', id, 'values', i));
  }
  if (copy.profile.inputs) {
    for (const [key, part] of entries(copy.profile.inputs)) copy.profile.inputs[key] = raw(part, 'profile', 'inputs', key);
  }
  for (const row of plan.instance.listeners) visitor.listener?.(row);
  for (const row of copy.instance.listeners) listener(row, 'instance', 'listeners', row.id);
  for (const row of plan.routes) visitor.route?.(row);
  for (const row of plan.checks) visitor.check?.(row);
  for (const row of copy.checks) {
    const at = ['checks', row.id];
    if (row.argv) command(row.argv, ...at, 'argv');
    if (row.url) row.url = value(row.url, ...at, 'url');
    if (row.bodyIncludes !== undefined) row.bodyIncludes = raw(row.bodyIncludes, ...at, 'bodyIncludes');
    for (const [key, part] of entries(row.environment)) row.environment[key] = value(part, ...at, 'environment', key);
  }
  for (const row of plan.jobs) visitor.job?.(row);
  for (const row of copy.jobs) job(row, 'jobs', row.id);
  for (const name of plan.identities ?? []) visitor.identity?.(name);
  if ('capabilities' in plan && 'capabilities' in copy) {
    const scopes = copy.capabilities = structuredClone(plan.capabilities);
    for (const row of scopes.native) {
      row.executable = raw(row.executable, 'capabilities', 'native', row.id, 'executable');
      endpoint(row.endpoint, 'capabilities', 'native', row.id, 'endpoint');
    }
    for (const row of scopes.listeners) listener(row, 'capabilities', 'listeners', row.id);
    for (const row of scopes.jobs) job(row, 'capabilities', 'jobs', row.id);
    for (const row of scopes.probes) probe(row.probe, 'capabilities', 'probes', row.id, 'probe');
    for (const row of scopes.checks) {
      if (row.executable !== undefined) row.executable = raw(row.executable, 'capabilities', 'checks', row.id, 'executable');
      if (row.url) row.url = value(row.url, 'capabilities', 'checks', row.id, 'url');
    }
  }
  for (const row of copy.inventory.workloads) {
    const at = ['inventory', 'workloads', row.id];
    if (typeof row.command === 'string') row.command = raw(row.command, ...at, 'command');
    else if (row.command) command(row.command, ...at, 'command');
    commands(row, at);
    probe(row.health, ...at, 'health');
    for (const variable of row.environment) {
      if (variable.value !== undefined) variable.value = raw(variable.value, ...at, 'environment', variable.key);
    }
  }
  return copy;
}
