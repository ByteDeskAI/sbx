import { join } from 'node:path';
import { DiscoveryError } from '../errors.js';
import { secretSource } from '../secrets/index.js';
import { RunError } from './errors.js';

export function unsupported(message, location) {
  throw new DiscoveryError('RUN_UNSUPPORTED', message, location);
}

export function references(data) {
  if (data?.kind === 'reference') return [data];
  return data?.kind === 'template' ? data.parts.filter((part) => typeof part !== 'string') : [];
}

// `secrets` is one opened secret source. It makes every generated value and test login of the run.
export function runtimeValues(plan, workloads, endpoints, listeners = new Map(), fixtures = new Map(),
  secrets = secretSource().open(), resolvedSecrets = new Map()) {
  // `${generated.<name>}`: one value for each name, shared by every workload that refers to it.
  const named = (name) => secrets.value({ id: 'generated:' + name, bytes: 24, encoding: 'hex' });
  const sensitive = new Set();
  for (const val of resolvedSecrets.values()) {
    if (val) sensitive.add(val);
  }
  const note = (data) => references(data).filter(({ phase }) => phase === 'generated')
    .forEach(({ field }) => sensitive.add(named(field)));
  for (const { environment = [], argvData = [], probe } of workloads.values()) {
    [...environment.map(({ value }) => value), ...argvData, ...probe?.argv ?? []].forEach(note);
  }
  const identities = Object.fromEntries((plan.identities ?? []).map((id) => [id, secrets.login(id)]));
  const string = (setting, location) => {
    if (String(setting).includes('\0')) unsupported('Runtime values cannot contain a NUL byte.', location);
    return String(setting);
  };
  function value(data, caller, location) {
    if (data.kind === 'literal') return data.value;
    if (data.kind === 'generated') return secrets.value(data);
    if (data.kind === 'template') {
      return data.parts.map((part) => typeof part === 'string' ? part : reference(part, caller, location)).join('');
    }
    return reference(data, caller, location);
  }
  function reference(data, caller, location) {
    const workload = workloads.get(data.target);
    if (data.phase === 'identity') return identities[data.target][data.field];
    if (data.phase === 'generated') return named(data.field);
    if (data.phase === 'secret') {
      if (!resolvedSecrets.has(data.field)) {
        throw new RunError('SECRET_MISSING', `Secret "${data.field}" was not resolved.`);
      }
      return resolvedSecrets.get(data.field);
    }
    if (data.phase === 'input') {
      const input = plan.inputs[data.field];
      const selected = input.value !== undefined ? input.value : input.default;
      return input.type === 'file' ? join(plan.inventory.tree.root, selected) : selected;
    }
    if (data.phase === 'output') {
      const output = workload.outputValues[data.field];
      return value(output.value, workload, output.location);
    }
    if (data.phase === 'environment') {
      const row = caller.environment.find(({ key }) => key === data.field);
      return value(row.value, caller, row.location);
    }
    if (data.phase === 'listener') {
      const listener = listeners.get(data.target);
      if (listener) return data.field === 'hostPort' ? listener.port : listener[data.field];
    }
    if (data.phase === 'fixture') {
      const exports = fixtures.get(caller.id);
      if (exports && Object.hasOwn(exports, data.field)) return exports[data.field];
    }
    if (data.phase === 'containerEndpoint') {
      if (data.field === 'host') return workload.id;
      const [port] = data.field === 'origin' ? workload.ports.filter(({ protocol }) => protocol === 'tcp') : workload.ports;
      if (data.field === 'port') return port.target;
      if (data.field === 'origin') return `${port.appProtocol}://${workload.id}:${port.target}`;
    }
    if (data.phase === 'hostEndpoint') {
      const choices = endpoints.get(data.target) ?? [];
      const [endpoint] = data.field === 'origin' ? choices.filter(({ origin }) => origin) : choices;
      if (endpoint) return data.field === 'hostPort' ? endpoint.port : endpoint[data.field];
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
