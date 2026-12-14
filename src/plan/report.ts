import type { Generated, Plan, PlanInventory, ResolvedInput, Value, Workload } from './contracts.ts';
type ReportWorkload = Omit<Workload, 'origin' | 'argvData' | 'argv' | 'outputs' | 'outputValues' | 'probe' | 'endpoint' | 'entrypoint' | 'environment'> & {
  argv: Workload['argvData'] | Workload['argv']; entrypoint: Workload['entrypoint']; endpoint: Workload['endpoint'];
  probe: Workload['probe']; outputs: NonNullable<Workload['outputValues']>;
  environment: (Omit<Workload['environment'][number], 'value'> & {value: Workload['environment'][number]['value']})[];
};
type ReportInput = Omit<ResolvedInput, 'default' | 'values'> & Partial<Pick<ResolvedInput, 'default' | 'values'>>;
export interface PlanReport extends Omit<Plan, 'issues' | 'inventory' | 'inputs' | 'workloads'> {
  inventory?: PlanInventory;
  inputs: Record<string, ReportInput>;
  workloads: ReportWorkload[];
}
import { entries } from './config.ts';
import { walkPlan } from './walk.ts';

const redacted = '[redacted]';

function redactValue(value: Value | Generated): Value | Generated {
  if (value.kind === 'literal') return { kind: 'literal', type: value.type, value: redacted };
  if (value.kind === 'template') {
    return { ...value, parts: value.parts.map((part) => typeof part === 'string' ? redacted : part) };
  }
  return value;
}

// The walk redacts every value position it knows. The functions below only choose fields and their order.
const redactPlan = (plan: Plan): Plan => walkPlan(plan, { value: redactValue, raw: () => redacted });

function probeReport<T extends Workload['probe']>(probe: T): T {
  if (!probe) return probe;
  const copy = { ...probe };
  // Keep the wire order stable for both Compose health checks and overlay probes.
  for (const key of ['test', 'argv', 'url'] as const) {
    if (!Object.hasOwn(copy, key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(copy, key);
    if (!descriptor) continue;
    Reflect.deleteProperty(copy, key);
    Object.defineProperty(copy, key, descriptor);
  }
  return copy;
}

function inventoryReport(inventory: PlanInventory): PlanInventory {
  return {
    ...inventory,
    workloads: inventory.workloads.map(({environment, command, entrypoint, health, ...fields}) => ({
      ...fields, ...(command !== undefined && {command}), ...(entrypoint !== undefined && {entrypoint}),
      ...(health && {health: probeReport(health)}),
      environment: environment.map(({ value, ...row }) => value === undefined ? row : { ...row, value }),
    })),
  };
}

export function planReport(plan: Plan, explain?: boolean): PlanReport {
  const { inventory, workloads, inputs, instance, checks, capabilities, issues, ...fields } = redactPlan(plan);
  return {
    ...fields,
    ...(explain ? { inventory: inventoryReport(inventory) } : {}),
    workloads: workloads.map(({
      origin, argv, argvData, entrypoint, probe, endpoint, outputs, outputValues, environment, ...workload
    }) => ({
      ...workload, argv: argvData ?? argv, entrypoint, endpoint, probe: probeReport(probe),
      outputs: Object.fromEntries(entries(outputValues)),
      environment: environment.map(({ value, ...row }) => ({ ...row, value })),
    })),
    inputs: Object.fromEntries(entries(inputs).map(([key, spec]) => [key, {
      type: spec.type, location: spec.location, sensitive: spec.sensitive ?? false,
      ...(spec.default !== undefined ? { default: spec.default } : {}),
      ...(spec.value !== undefined ? { value: spec.value } : {}),
      ...(spec.values.length ? { values: spec.values } : {}),
    }])),
    instance,
    checks: checks.map(({ argv, url, bodyIncludes, environment, ...check }) => ({
      ...check, argv, url, ...(bodyIncludes !== undefined && {bodyIncludes}), environment,
    })),
    capabilities: {
      ...capabilities,
      probes: capabilities.probes.map(({ id, probe }) => ({ id, probe: probeReport(probe) })),
      checks: capabilities.checks.map(({ executable, url, ...scope }) => ({
        ...scope, executable, url,
      })),
    },
  };
}
