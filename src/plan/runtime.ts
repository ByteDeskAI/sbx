import type { SourceLocation } from '../errors.ts';
import type { Options } from '../plugins/provider.ts';
import type { Pin } from '../plugins/store.ts';
import type { Recipes } from '../recipes/contracts.ts';
import type { Tree } from '../tree.ts';
import type { Overlay } from './config.ts';
import type { Edge, Generated, Listener, Locate, PlannedCheck, PlannedJob, PlannedRoute, Profile, Reference,
  ResolvedInput, SourceRow, Value, Work } from './contracts.ts';
import type { Caller, Values } from './values.ts';

type Plans = ReadonlyMap<string, Work>;
type Sources = ReadonlyMap<string, SourceRow>;
type Listeners = Map<string, Listener>;
interface Routes { routes: PlannedRoute[]; allRoutes: PlannedRoute[] }
interface OutputNode { value: Value | Generated; location: SourceLocation }
type ScopedCheck = PlannedCheck & { requiredServices: string[] };
function rawArgs(args: string[] | Value[]): args is string[] {
  return args.every((arg) => typeof arg === 'string');
}
import { detectedVersion, entries, fail, own, projectPath } from './config.ts';
import { checkCycles, runnable } from './graph.ts';
import { hasPlugin, selectPlugin } from '../plugins/provider.ts';
import { seeders } from '../seed/index.ts';
import { isSelected } from './workloads.ts';

function managedUrl(values: Values, value: string, caller: Caller, location: SourceLocation): Value {
  const result = values.compile(value, caller, location, { expected: 'url' });
  const first = result.kind === 'template' ? result.parts[0] : result;
  if (!first || typeof first === 'string' || !('phase' in first) || !['hostEndpoint', 'containerEndpoint', 'listener'].includes(first.phase)) {
    fail('INVALID_REFERENCE', 'Use a managed endpoint or listener origin in the URL.', location);
  }
  return result;
}

export function compileWorkloadValues(plans: Plans, values: Values): void {
  for (const plan of plans.values()) {
    if (!runnable(plan)) continue;
    const at = plan.locations;
    // Compose commands keep their original command form. Explicit argv uses the typed grammar.
    if (plan.argvForm === 'argv' && Array.isArray(plan.argv)) {
      plan.argvData = values.argv(plan.argv, plan, (index) => at('argv', index));
    }
    if (plan.endpoint && typeof plan.endpoint.port !== 'object' && plan.endpoint.port !== 'auto') {
      plan.endpoint.port = values.compile(plan.endpoint.port, plan, at('endpoint', 'port'), { expected: 'port', inputsOnly: true });
    }
    if (!plan.probe || !('kind' in plan.probe)) continue;
    if (plan.probe.kind === 'http' && typeof plan.probe.url === 'string') {
      plan.probe = { ...plan.probe, url: managedUrl(values, plan.probe.url, plan, at('probe', 'url')) };
    }
    if (plan.probe.kind === 'argv' && plan.probe.argv && rawArgs(plan.probe.argv)) {
      plan.probe = { ...plan.probe, argv: values.argv(plan.probe.argv, plan, (i) => at('probe', 'argv', i)) ?? [] };
    }
    if (plan.probe?.kind === 'tcp' && !plan.endpoint && !plan.ports.some(({ protocol }) => protocol === 'tcp')) {
      fail('INVALID_ATTACHMENT', 'A TCP probe needs a TCP endpoint.', at('probe'));
    }
  }
}

function valueReferences(value: Value | Generated): Reference[] {
  if (value.kind === 'reference') return [value];
  return value.kind === 'template' ? value.parts.filter((part) => typeof part !== 'string') : [];
}

export function compileOutputs(plans: Plans, values: Values): void {
  for (const plan of plans.values()) {
    if (!runnable(plan)) continue;
    plan.outputValues = Object.fromEntries(entries(plan.outputs).map(([id, spec]) => {
      const location = plan.locations('outputs', id, 'from');
      const value = values.compile(spec.from, plan, location, { expected: spec.type, output: true });
      if (value.kind === 'literal' || value.kind === 'template') {
        fail('INVALID_REFERENCE', 'An output must refer to an effective environment value, endpoint or fixture export.', location);
      }
      return [id, { value, sensitive: spec.sensitive ?? false, location }];
    }));
    const nodes = new Map<string, OutputNode>();
    for (const [name, output] of entries(plan.outputValues)) nodes.set(`output.${name}`, output);
    for (const { key, value, location } of plan.environment) {
      if (value) nodes.set(`environment.${key}`, { value, location });
    }
    checkCycles(nodes.keys(), (id) => {
      const node = nodes.get(id);
      if (!node) return [];
      return valueReferences(node.value).flatMap(({ phase, target, field }) => {
        if (phase === 'environment') return [{ target: `environment.${field}`, location: node.location }];
        if (phase === 'output' && target === plan.id) return [{ target: `output.${field}`, location: node.location }];
        return [];
      });
    }, 'DEPENDENCY_CYCLE', 'The workload output and environment values form a cycle.');
  }
}

export async function compileJobs(config: Overlay, plans: Plans, inputs: ReadonlyMap<string, ResolvedInput>, tree: Tree,
  profile: Profile, sources: Sources, recipes: Recipes, plugins: Options, use?: (pin: Pin) => void): Promise<PlannedJob[]> {
  const results: PlannedJob[] = [];
  const builtins = seeders.snapshot();
  for (const [id, spec] of entries(config.data.jobs)) {
    const plan = plans.get(id);
    const at: Locate = (...path) => config.at('jobs', id, ...path);
    const source = sources.get(id);
    if (!plan || !source) fail('INVALID_REFERENCE', 'Missing job classification.', at());
    const input = spec.enabledBy ? inputs.get(spec.enabledBy) : undefined;
    if (spec.enabledBy && input?.type !== 'boolean') fail('INVALID_REFERENCE', 'A conditional job needs a declared boolean input.', at('enabledBy'));
    plan.stage = spec.stage;
    let seed;
    if (spec.seed) {
      const location = at('seed', 'database');
      const target = plans.get(spec.seed.database);
      if (target?.run !== 'container' || target.role !== 'long-running') {
        fail('INVALID_SEED_TARGET', 'A seed job needs a long-running container workload.', location);
      }
      const dependency = plan.dependencies.find(({ target: targetId }) => targetId === target.id);
      if (dependency?.condition === 'completedSuccessfully') {
        fail('INVALID_SEED_TARGET', 'The database container must keep running while the seed job executes.', location);
      }
      if (dependency) dependency.required = true;
      else plan.dependencies.push({ target: target.id, condition: 'started', required: true, restart: false, location });
      // The overlay names the seeder, or the recipe for the database image does. PostgreSQL is the default.
      const type = spec.seed.seeder ?? recipes.match(target.image)?.seeder ?? 'postgres';
      const named = spec.seed.seeder === undefined ? location : at('seed', 'seeder');
      // A built-in seeder keeps its name. Any other name is a seeder plug-in installed on this machine.
      const plugin = !builtins.has(type) && await hasPlugin('seeder', type, plugins);
      const seeder = plugin ? undefined : builtins.get(type, named);
      if (plugin) {
        const provider = await selectPlugin('seeder', type, { ...plugins, location: named });
        use?.(provider.plugin);
      }
      if (Boolean(seeder?.file) !== (spec.seed.file !== undefined)) {
        fail('INVALID_SEED_TARGET', seeder?.file ? `The ${type} seeder needs the database \`file\` in place of \`user\` and \`name\`.`
          : `The ${type} seeder needs \`user\` and \`name\`, and takes no \`file\`.`, at('seed'));
      }
      seed = { schemas: seeder?.schemas?.(spec.seed) ?? ['public'], seed: 1, rows: 10, tables: {}, ...spec.seed, seeder: type };
    }
    const paths: Pick<PlannedJob, 'inputs' | 'exclude' | 'outputs'> = {};
    for (const field of ['inputs', 'exclude', 'outputs'] as const) {
      if (spec[field] === undefined) continue;
      paths[field] = [];
      for (const [i, path] of spec[field].entries()) {
        paths[field].push(await projectPath(tree.root, path, 'path', at(field, i), { future: true }));
      }
    }
    for (const [index, consumer] of (spec.consumers ?? []).entries()) {
      const target = plans.get(consumer);
      const location = at('consumers', index);
      if (!runnable(target)) fail('INVALID_DEPENDENCY', 'A build output consumer must be runnable.', location);
      target.dependencies.push({ target: id, condition: 'completedSuccessfully', required: true, restart: false, location });
    }
    const active = isSelected(source, profile);
    const effectiveInput = input ? (input.value ?? input.default) : undefined;
    const status = !active ? 'inactive' : effectiveInput === false ? 'skipped' : spec.enabledBy && effectiveInput === undefined ? 'conditional' : 'planned';
    results.push({
      id, stage: spec.stage, status, enabledBy: spec.enabledBy, timeoutMs: spec.timeoutMs,
      onFailure: spec.onFailure ?? 'fail', ...paths, consumers: spec.consumers, seed,
    });
  }
  return results;
}

export function readListeners(config: Overlay): Listeners {
  return new Map(entries(config.data.instance?.listeners).map(([id, spec]) => [
    id, { id, bind: '127.0.0.1', port: 'auto', tls: 'off', ...spec, location: config.at('instance', 'listeners', id) },
  ]));
}

export async function compileListeners(listeners: Listeners, config: Overlay, values: Values, root: string): Promise<void> {
  for (const [id, listener] of listeners) {
    const at: Locate = (...keys) => config.at('instance', 'listeners', id, ...keys);
    if (typeof listener.port !== 'object' && listener.port !== 'auto') {
      listener.port = values.compile(listener.port, null, at('port'), { expected: 'port', inputsOnly: true });
    }
    const tls = listener.tls;
    if (tls === 'off') continue;
    if (tls.provider) {
      if (!rawArgs(tls.provider.argv)) continue;
      const argv = values.argv(tls.provider.argv, null, (index) => at('tls', 'provider', 'argv', index));
      listener.tls = { provider: { ...tls.provider, argv: argv ?? [] } };
    } else {
      const files: Partial<Record<'cert' | 'key' | 'ca', string>> = {};
      listener.tls = files;
      for (const [field, path] of Object.entries(tls)) {
        if (field !== 'cert' && field !== 'key' && field !== 'ca' || typeof path !== 'string') continue;
        files[field] = await projectPath(root, path, 'file', at('tls', field));
      }
    }
  }
}

export function compileRoutes(config: Overlay, plans: Plans, sources: Sources, listeners: Listeners,
  profiles: ReadonlyMap<string | null, Profile>, selected: Profile): Routes {
  const routes = new Map<string, PlannedRoute>();
  const conflicts = new Set();
  const scoped = config.version === detectedVersion;
  for (const [id, route] of entries(config.data.routes)) {
    const at: Locate = (...path) => config.at('routes', id, ...path);
    if (!listeners.has(route.listener)) fail('INVALID_REFERENCE', 'The route listener is undeclared.', at('listener'));
    if (route.stripPrefix && (route.reject || route.match.kind !== 'prefix') || route.reject && route.websocket) {
      fail('INVALID_ROUTE', 'The route options are incompatible with its match or action.', at());
    }
    const path = route.match.kind === 'prefix' ? route.match.path.replace(/\/+$/, '') || '/' : route.match.path;
    const signature = JSON.stringify([route.listener, route.match.kind, path]);
    if (conflicts.has(signature)) fail('ROUTE_CONFLICT', 'Two routes have the same match precedence.', at('match'));
    conflicts.add(signature);
    routes.set(id, { id, ...route, target: route.target, match: { ...route.match, path }, location: at() });
  }
  for (const [name, profile] of profiles) {
    for (const id of Object.keys(profile.routes ?? {})) {
      if (!routes.has(id) || routes.get(id)?.reject) {
        fail('INVALID_REFERENCE', 'A route override must name a declared forwarding route.', config.at('profiles', name ?? '', 'routes', id));
      }
    }
    for (const route of routes.values()) {
      if (route.reject) continue;
      const override = own(profile.routes, route.id);
      const target = override ?? route.target;
      const source = target ? sources.get(target) : undefined;
      const plan = target ? plans.get(target) : undefined;
      const effective = plan?.run === 'fake' ? plans.get(plan.replacement ?? '') : plan;
      const activeRequired = !scoped || override !== undefined;
      if (!runnable(effective) || (activeRequired && (!source || !isSelected(source, profile))) ||
          !(effective.endpoint?.protocol === 'tcp' || effective.ports.some(({ protocol }) => protocol === 'tcp'))) {
        fail('INVALID_REFERENCE', 'A route requires an active runnable target with a TCP endpoint.',
          override ? config.at('profiles', name ?? '', 'routes', route.id) : route.location);
      }
    }
  }
  const allRoutes = [...routes.values()].map((route) => ({ ...route, target: own(selected.routes, route.id) ?? route.target }));
  const activeRoutes = scoped
    ? allRoutes.filter((route) => route.reject || (route.target && plans.get(route.target)?.active))
    : allRoutes;
  return { routes: activeRoutes, allRoutes };
}

export function matchRouteTarget(urlValue: Value | undefined, allRoutes: readonly PlannedRoute[]): string | null {
  if (!urlValue || urlValue.kind !== 'template') return null;
  const [origin, next] = urlValue.parts;
  if (typeof origin === 'string' || origin?.phase !== 'listener' || typeof next !== 'string') return null;
  const cleanPath = next.split(/[?#]/)[0] || '/';
  const normalized = cleanPath.length > 1 ? cleanPath.replace(/\/+$/, '') : cleanPath;
  const candidates = allRoutes.filter(({ listener }) => listener === origin.target);
  const exact = candidates.find(({ match }) => match.kind === 'exact' && (match.path === cleanPath || match.path === normalized));
  if (exact) return exact.target ?? null;
  let best = null;
  for (const route of candidates) {
    if (route.match.kind !== 'prefix') continue;
    const prefix = route.match.path;
    const matches = prefix === '/' || cleanPath === prefix || cleanPath.startsWith(prefix + '/');
    if (matches && (!best || prefix.length > best.match.path.length)) best = route;
  }
  return best?.target ?? null;
}

export function compileChecks(config: Overlay, values: Values): ScopedCheck[] {
  return entries(config.data.checks).map(([id, spec]) => {
    const at: Locate = (...path) => config.at('checks', id, ...path);
    if (spec.method && !['GET', 'HEAD'].includes(spec.method) && !spec.mutating) {
      fail('INVALID_CHECK', 'Declare a mutating HTTP check explicitly.', at('method'));
    }
    const caller: {run: 'check'; references: Edge[]} = { run: 'check', references: [] };
    const { services: requiredServices, ...checkSpec } = spec;
    return {
      id, ...checkSpec, location: at(), references: caller.references,
      requiredServices: requiredServices ?? [],
      url: spec.url ? managedUrl(values, spec.url, caller, at('url')) : undefined,
      argv: values.argv(spec.argv, caller, (index) => at('argv', index)),
      environment: Object.fromEntries(entries(spec.environment).map(([key, value]) => [key, values.compile(value, caller, at('environment', key), { identityPassword: true })])),
    };
  });
}
