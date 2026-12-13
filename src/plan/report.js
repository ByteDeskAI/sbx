import { entries } from './config.js';
import { walkPlan } from './walk.js';

const redacted = '[redacted]';

function redactValue(value) {
  if (value.kind === 'literal') return { kind: 'literal', type: value.type, value: redacted };
  if (value.kind === 'template') {
    return { ...value, parts: value.parts.map((part) => typeof part === 'string' ? redacted : part) };
  }
  return value;
}

// The walk redacts every value position it knows. The functions below only choose fields and their order.
const redactPlan = (plan) => walkPlan(plan, { value: redactValue, raw: () => redacted });

function probeReport(probe) {
  if (!probe) return undefined;
  const { test, argv, url, ...fields } = probe;
  return { ...fields, test, argv, url };
}

function inventoryReport(inventory) {
  return {
    ...inventory,
    workloads: inventory.workloads.map(({ environment, command, entrypoint, health, ...source }) => ({
      ...source, command, entrypoint, health: probeReport(health),
      environment: environment.map(({ value, ...row }) => value === undefined ? row : { ...row, value }),
    })),
  };
}

export function planReport(plan, explain) {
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
      ...check, argv, url, bodyIncludes, environment,
    })),
    capabilities: {
      ...capabilities,
      probes: capabilities.probes.map(({ id, probe }) => ({ id, probe: probeReport(probe) })),
      checks: capabilities.checks.map(({ executable, url, ...scope }) => ({
        ...scope, ...(executable === undefined ? {} : { executable }), url,
      })),
    },
  };
}
