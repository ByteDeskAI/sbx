import type { SourceLocation } from '../errors.ts';
import type { Overlay } from './config.ts';
import type { Locate, Primitive, Reference, ResolvedInput, Value, Work } from './contracts.ts';
import type { Scalar, ValueType } from './overlay.ts';

interface InputOptions {
  profileInputs?: Record<string, Scalar>; cliInputs?: ReadonlyMap<string, string>; profileName?: string | null;
}
interface Scope { generated?: boolean }
interface Names { has(name: string): boolean }
interface Options {
  expected?: ValueType; inputsOnly?: boolean; literalOnly?: boolean; output?: boolean; identityPassword?: boolean;
}
export type Caller = (Partial<Pick<Work, 'environment' | 'references'>> & { run?: Work['run'] | 'check' }) | null;
export interface Values {
  compile(value: Scalar, caller: Caller, location: SourceLocation, options?: Options): Value;
  argv(argv: string[] | undefined, caller: Caller, at: (index: number) => SourceLocation): Value[] | undefined;
}
interface Port { protocol?: string; scheme?: string; appProtocol?: string | undefined }
export function primitive(value: Scalar): Primitive {
  return typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'string';
}
import { isExpression } from '../compose/fields.ts';
import { entries, fail, own, projectPath } from './config.ts';
import { coerceCliInputValue } from './expand.ts';

const intrinsicTypes: Record<string, ValueType> = {
  host: 'string', port: 'port', hostPort: 'port', origin: 'url',
};
const tokenPattern = /\$\{([^{}]+)\}/g;

function literalType(value: Scalar, type: ValueType): boolean {
  if (type === 'port') return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
  if (type === 'file') return typeof value === 'string';
  if (type === 'url') {
    if (typeof value !== 'string') return false;
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
    } catch {
      return false;
    }
  }
  return typeof value === type;
}

function representation(type: ValueType): Primitive {
  return type === 'file' || type === 'url' ? 'string' : type === 'port' ? 'number' : type;
}

function compatible(type: ValueType, expected: ValueType): boolean {
  return type === expected || representation(type) === expected;
}

export async function compileInputs(config: Overlay, root: string,
  { profileInputs = {}, cliInputs = new Map<string, string>(), profileName = null }: InputOptions = {}): Promise<Map<string, ResolvedInput>> {
  const inputs = new Map<string, ResolvedInput>();
  for (const cliKey of cliInputs.keys()) {
    if (!Object.hasOwn(config.data.inputs ?? {}, cliKey)) {
      fail('INVALID_INPUT', `Unknown input "${cliKey}".`, config.at('inputs'));
    }
  }
  for (const [id, spec] of entries(config.data.inputs)) {
    const at: Locate = (...path) => config.at('inputs', id, ...path);
    async function checked(value: Scalar, location: SourceLocation): Promise<Scalar> {
      if (!literalType(value, spec.type) || isExpression(value)) {
        fail('INVALID_INPUT', 'An input value must be a literal of its declared type.', location);
      }
      return spec.type === 'file' && typeof value === 'string' ? projectPath(root, value, 'file', location) : value;
    }
    const values: Scalar[] = [];
    for (const [index, value] of (spec.values ?? []).entries()) {
      values.push(await checked(value, at('values', index)));
    }
    const defaultValue = spec.default === undefined ? undefined : await checked(spec.default, at('default'));
    if (values.length && defaultValue !== undefined && !values.includes(defaultValue)) {
      fail('INVALID_INPUT', 'The input default must be among its allowed values.', at('default'));
    }
    let selectedValue;
    let selectedLocation;
    const cli = cliInputs.get(id);
    const profile = own(profileInputs, id);
    if (cli !== undefined) {
      selectedLocation = at();
      selectedValue = await checked(coerceCliInputValue(cli, spec.type, selectedLocation), selectedLocation);
    } else if (profile !== undefined) {
      selectedLocation = profileName ? config.at('profiles', profileName, 'inputs', id) : at();
      selectedValue = await checked(profile, selectedLocation);
    }
    if (selectedValue !== undefined && values.length && !values.includes(selectedValue)) {
      fail('INVALID_INPUT', 'The selected input value must be among its allowed values.', selectedLocation);
    }
    inputs.set(id, {
      ...spec,
      values,
      default: defaultValue,
      ...(selectedValue !== undefined ? { value: selectedValue } : {}),
      location: at(),
    });
  }
  return inputs;
}

// `generated` allows `${generated.<name>}`, which only a sandbox/v1alpha2 overlay may use.
export function valueCompiler(plans: ReadonlyMap<string, Work>, inputs: ReadonlyMap<string, ResolvedInput>,
  listeners: Names, identities: Names, { generated = false }: Scope = {}): Values {
  function invalid(location: SourceLocation): never {
    fail('INVALID_REFERENCE', 'Use a declared input, identity, endpoint or output reference available to this consumer.', location);
  }

  function portFor(target: Work, field: string): Port | undefined {
    if (target.run === 'native') return target.endpoint;
    const endpoints = field === 'origin' ? target.ports.filter(({ protocol }) => protocol === 'tcp') : target.ports;
    if (endpoints.length === 1 && typeof endpoints[0]?.target === 'number') return endpoints[0];
    return undefined;
  }

  function reference(path: string, caller: Caller, location: SourceLocation, options: Options): Reference {
    const id = '[A-Za-z0-9_][A-Za-z0-9_.-]*';
    const simple = new RegExp(`^(inputs|env|fixture)\\.(${id})$`).exec(path);
    const endpoint = new RegExp(`^(services|listeners)\\.(${id})\\.(hostPort|host|port|origin)$`).exec(path);
    const output = new RegExp(`^services\\.(${id})\\.outputs\\.(${id})$`).exec(path);
    const identity = /^identities\.([A-Za-z0-9_-]+)\.(username|email|password)$/.exec(path);
    const secret = generated && /^generated\.([a-z][a-z0-9-]{0,47})$/.exec(path);
    const externalSecret = generated && /^secrets\.([A-Za-z_][A-Za-z0-9_]{0,63})$/.exec(path);
    let type: ValueType | undefined;
    let target;
    let phase: Reference['phase'] | undefined;
    let field: string | undefined;
    let namespace;
    if (secret) {
      // The plan keeps the name only. The value is made when a run starts and never leaves it.
      if (options.inputsOnly || !caller || options.output) invalid(location);
      [namespace, field, phase, type] = ['generated', secret[1], 'generated', 'string'];
    } else if (externalSecret) {
      // Resolved in memory via secret-provider@0.1 when a run starts. The plan and grant keep only the key name.
      if (options.inputsOnly || !caller || options.output) invalid(location);
      [namespace, field, phase, type] = ['secrets', externalSecret[1], 'secret', 'string'];
    } else if (identity) {
      [, target, field] = identity;
      if (options.inputsOnly || !caller || !target || !identities.has(target) ||
          (field === 'password' && !options.identityPassword)) invalid(location);
      namespace = 'identities';
      phase = 'identity';
      type = 'string';
    } else if (simple) {
      [, namespace, field] = simple;
      if (!field) invalid(location);
      if (namespace === 'inputs') {
        type = inputs.get(field)?.type;
        phase = 'input';
      } else if (namespace === 'env' && options.output) {
        const row = caller?.environment?.find(({ key, action }) => key === field && action !== 'drop');
        type = row?.value?.domain ?? row?.value?.type;
        phase = 'environment';
      } else if (namespace === 'fixture' && options.output && caller?.run === 'native') {
        type = options.expected;
        phase = 'fixture';
      }
      if (options.inputsOnly && namespace !== 'inputs') invalid(location);
    } else if (!options.inputsOnly && (endpoint || output)) {
      namespace = output ? 'services' : endpoint?.[1];
      const name = output ? output[1] : endpoint?.[2];
      field = output ? output[2] : endpoint?.[3];
      if (!name || !field) invalid(location);
      if (namespace === 'listeners') {
        if (caller?.run === 'container' || !listeners.has(name)) invalid(location);
        type = own(intrinsicTypes, field);
        target = name;
        phase = 'listener';
      } else {
        const logical = plans.get(name);
        if (!logical) invalid(location);
        const provider = logical.run === 'fake' ? plans.get(logical.replacement ?? '') : logical;
        if (!provider || (provider.run !== 'native' && provider.run !== 'container')) invalid(location);
        target = provider.id;
        if (output) {
          type = own(provider.outputs, field)?.type;
          if (caller?.run === 'container' && provider.run === 'native' && type && ['url', 'port', 'file'].includes(type)) invalid(location);
          phase = 'output';
        } else {
          const port = portFor(provider, field);
          const containerCaller = caller?.run === 'container';
          const privateHost = containerCaller && provider.run === 'container' && field === 'host';
          if ((!port && !privateHost) || (containerCaller && (provider.run === 'native' || field === 'hostPort'))) invalid(location);
          type = own(intrinsicTypes, field);
          phase = caller?.run === 'container' ? 'containerEndpoint' : 'hostEndpoint';
          if (field === 'origin' && (!port || port.protocol !== 'tcp' ||
              (!port.scheme && !['http', 'https'].includes(port.appProtocol ?? '')))) invalid(location);
        }
        if (provider !== caller || logical !== provider) {
          caller?.references?.push({ target: logical.id, condition: 'started', required: true, restart: false, location });
        }
      }
    }
    if (!type || !phase || !namespace || !field) invalid(location);
    return { path, namespace, target, field, phase, type: representation(type), domain: type };
  }

  function compile(value: Scalar, caller: Caller, location: SourceLocation, options: Options = {}): Value {
    const { expected, literalOnly } = options;
    const matches = typeof value === 'string' ? [...value.matchAll(tokenPattern)] : [];
    if (matches.length === 0) {
      if (isExpression(value)) invalid(location);
      if (expected && !literalType(value, expected)) {
        fail('REFERENCE_TYPE', 'The value does not have the type required by this field.', location);
      }
      return { kind: 'literal', type: primitive(value), domain: expected, value };
    }
    if (literalOnly || typeof value !== 'string') invalid(location);
    const parts: (string | Reference)[] = [];
    let end = 0;
    for (const match of matches) {
      const prefix = value.slice(end, match.index);
      if (isExpression(prefix)) invalid(location);
      if (prefix) parts.push(prefix);
      if (!match[1]) invalid(location);
      parts.push(reference(match[1], caller, location, options));
      end = match.index + match[0].length;
    }
    const suffix = value.slice(end);
    if (isExpression(suffix)) invalid(location);
    if (suffix) parts.push(suffix);
    if (parts.length === 1) {
      const ref = parts[0];
      if (!ref || typeof ref === 'string') invalid(location);
      if (expected && !compatible(ref.domain, expected)) {
        fail('REFERENCE_TYPE', 'The reference does not have the type required by this field.', location);
      }
      return { kind: 'reference', ...ref };
    }
    // URL templates must start with a run-managed origin. Port and file fields require a single typed value.
    const managedUrl = expected === 'url' && parts[0] && typeof parts[0] !== 'string' && parts[0].domain === 'url' && parts[0].phase !== 'input' &&
      typeof parts[1] === 'string' && /^\/(?![\\/])/.test(parts[1]);
    if (expected && expected !== 'string' && !managedUrl) {
      fail('REFERENCE_TYPE', 'The field requires a single typed reference.', location);
    }
    return { kind: 'template', type: 'string', domain: expected, parts };
  }

  return {
    compile,
    argv(argv, caller, at) {
      if (!argv) return argv;
      if (!argv[0]?.trim()) fail('INVALID_COMMAND', 'A command needs a nonempty executable.', at(0));
      return argv.map((arg, i) => compile(arg, caller, at(i), i === 0 ? { expected: 'string', literalOnly: true } : {}));
    },
  };
}
