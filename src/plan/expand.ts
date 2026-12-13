import type { Data, YamlNode } from '../compose/yaml.ts';
import type { SourceLocation } from '../errors.ts';
import type { EngineOptions, InlineCheck, Job, Mounts, Needs, Scalar, Service, ServiceCheck, ValueType } from './overlay.ts';
import { checkCycles } from './cycles.ts';
import { detectedVersion, entries, fail, isTemplate, type Overlay } from './config.ts';

type Path = (string | number)[];
interface Instantiation { spec: Service; usedTemplates: string[] }
interface LocatedService { spec: Service; origins: string[][] }
export interface ProfileSpec {
  name: string;
  positive: boolean;
  directServices: string[] | null;
  directJobs: string[] | null;
  inputs: Record<string, Scalar>;
  routes: Record<string, string>;
}
interface Expansion {
  config: Overlay;
  effectiveProfile: string | undefined;
  defaultProfile: string | null;
  profileSpecs: Map<string, ProfileSpec>;
}
interface SelectionEdge { target: string; effectiveTarget?: string; required?: boolean | string }
interface SelectionNode {
  run?: string | undefined;
  replacement?: string | undefined;
  dependencies?: readonly SelectionEdge[];
  references?: readonly SelectionEdge[];
}
export type Provenance = { kind: 'profile'; profile: string } |
  { kind: 'dependency'; profile: string; requiredBy: string[] };
interface Selection { activeIds: Set<string>; provenance: Map<string, Provenance> }

function inlineCheck(check: ServiceCheck): check is InlineCheck {
  return (Object.hasOwn(check, 'url') && typeof check.url === 'string') ||
    (Object.hasOwn(check, 'argv') && Array.isArray(check.argv));
}
const selfIdPattern = /\$\{self\.id\}/g;

/**
 * Substitutes `${self.id}` recursively across all string values in a template fragment.
 */
function substituteSelfId(value: Data, serviceId: string): Data {
  if (typeof value === 'string') return value.replace(selfIdPattern, serviceId);
  if (Array.isArray(value)) return value.map((item) => substituteSelfId(item, serviceId));
  if (value === null || typeof value !== 'object') return value;
  const out: { [key: string]: Data } = {};
  for (const [key, item] of Object.entries(value)) {
    out[key.replace(selfIdPattern, serviceId)] = substituteSelfId(item, serviceId);
  }
  return out;
}

function needTarget(entry: Needs[number]): string {
  return typeof entry === 'string' ? entry : entry.target;
}

function mergeNeeds(baseNeeds?: Needs, overrideNeeds?: Needs, replaceNeeds?: Needs): Pick<Service, 'needs' | 'replaceNeeds'> {
  if (replaceNeeds !== undefined) return { replaceNeeds };
  if (baseNeeds === undefined && overrideNeeds === undefined) return {};
  if (baseNeeds === undefined) return overrideNeeds ? { needs: overrideNeeds } : {};
  if (overrideNeeds === undefined) return { needs: baseNeeds };
  const merged = new Map<string, Needs[number]>();
  for (const item of baseNeeds) merged.set(needTarget(item), item);
  for (const item of overrideNeeds) merged.set(needTarget(item), item);
  return { needs: [...merged.values()] };
}

function mergeStorage(baseStorage?: Mounts, overrideStorage?: Mounts): Mounts | undefined {
  if (baseStorage === undefined && overrideStorage === undefined) return undefined;
  if (baseStorage === undefined) return overrideStorage;
  if (overrideStorage === undefined) return baseStorage;
  const merged = new Map<string, Mounts[number]>();
  for (const item of baseStorage) merged.set(item.target, item);
  for (const item of overrideStorage) merged.set(item.target, item);
  return [...merged.values()];
}

function mergeEngineOptions(baseOptions?: EngineOptions, overrideOptions?: EngineOptions): EngineOptions | undefined {
  if (baseOptions === undefined && overrideOptions === undefined) return undefined;
  if (!baseOptions) return overrideOptions;
  if (!overrideOptions) return baseOptions;
  const engines = new Set([...Object.keys(baseOptions), ...Object.keys(overrideOptions)]);
  const out: EngineOptions = {};
  for (const engine of engines) {
    out[engine] = { ...(baseOptions[engine] ?? {}), ...(overrideOptions[engine] ?? {}) };
  }
  return out;
}

/**
 * Merges a child service/template specification over a base template specification.
 */
export function mergeServiceSpecs(base: Service, override: Service): Service {
  const result = { ...base, ...override };
  delete result.use;
  delete result.needs;
  delete result.replaceNeeds;

  Object.assign(result, mergeNeeds(base.needs, override.needs, override.replaceNeeds));
  const storage = mergeStorage(base.storage, override.storage);
  if (storage !== undefined) result.storage = storage;

  if (base.addEnv || override.addEnv) result.addEnv = { ...base.addEnv, ...override.addEnv };
  if (base.outputs || override.outputs) result.outputs = { ...base.outputs, ...override.outputs };
  if (base.envFiles || override.envFiles) result.envFiles = { ...base.envFiles, ...override.envFiles };
  const engineOptions = mergeEngineOptions(base.engineOptions, override.engineOptions);
  if (engineOptions !== undefined) result.engineOptions = engineOptions;

  return result;
}

/**
 * Parses CLI `--input <name>=<value>` strings and coerces values to each declared input's type.
 */
export function parseCliInputs(rawInputs: readonly string[] = []): Map<string, string> {
  const parsed = new Map<string, string>();
  for (const entry of rawInputs) {
    const eq = typeof entry === 'string' ? entry.indexOf('=') : -1;
    if (eq <= 0) fail('INVALID_ARGUMENT', 'Pass --input as <name>=<value>.');
    const key = entry.slice(0, eq).trim();
    const raw = entry.slice(eq + 1);
    if (!key) fail('INVALID_ARGUMENT', 'Pass --input as <name>=<value>.');
    parsed.set(key, raw);
  }
  return parsed;
}

/**
 * Coerces a raw CLI string to the declared input scalar type.
 */
export function coerceCliInputValue(raw: string, type: ValueType, location: SourceLocation): Scalar {
  if (type === 'boolean') {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    fail('INVALID_INPUT', 'Boolean input must be true or false.', location);
  }
  if (type === 'number' || type === 'port') {
    if (!raw.trim() || Number.isNaN(Number(raw))) fail('INVALID_INPUT', `Input must be a valid ${type}.`, location);
    const num = Number(raw);
    if (!Number.isFinite(num)) fail('INVALID_INPUT', `Input must be a finite ${type}.`, location);
    if (type === 'port' && (!Number.isInteger(num) || num < 1 || num > 65535)) {
      fail('INVALID_INPUT', 'Port input must be an integer from 1 to 65535.', location);
    }
    return num;
  }
  return raw;
}

function buildAstNode(value: Data, locate: (path: Path) => SourceLocation, path: Path = []): YamlNode {
  const location = locate(path);
  if (Array.isArray(value)) {
    return {
      kind: 'sequence',
      items: value.map((item, index) => buildAstNode(item, locate, [...path, String(index)])),
      location,
      keyLocation: location,
      via: [],
    };
  }
  if (value === null || typeof value !== 'object') {
    return { kind: 'scalar', value, location, keyLocation: location, via: [] };
  }
  const mapEntries = new Map(
    Object.entries(value).map(([key, item]) => [key, buildAstNode(item, locate, [...path, key])]),
  );
  return { kind: 'mapping', entries: mapEntries, location, keyLocation: location, via: [] };
}

function lookupOriginalNode(config: Overlay, prefix: Path, rest: Path): YamlNode | undefined {
  return config.node?.(...prefix, ...rest);
}

/**
 * Expands `sandbox/v1alpha2` templates, inline service routes/checks, `defaultProfile`, and positive
 * profile service maps into a canonical overlay view while validating every declared profile up front.
 */
export function expandOverlay(config: Overlay, requestedProfile?: string): Expansion {
  if (config.version !== detectedVersion) {
    return {
      config,
      effectiveProfile: requestedProfile,
      defaultProfile: null,
      profileSpecs: new Map(),
    };
  }

  const data = config.data;
  const templates = data.templates ?? {};
  const profiles = data.profiles ?? {};
  const defaultProfile = data.defaultProfile ?? null;

  if (defaultProfile !== null && !Object.hasOwn(profiles, defaultProfile)) {
    fail('INVALID_PROFILE', `The defaultProfile "${defaultProfile}" is not declared in profiles.`, config.at('defaultProfile'));
  }

  // 1. Validate template inheritance graph (unknown references & cycles).
  for (const [tid, spec] of entries(templates)) {
    if (spec.use !== undefined && !Object.hasOwn(templates, spec.use)) {
      fail('INVALID_REFERENCE', `Unknown service template "${spec.use}".`, config.at('templates', tid, 'use'));
    }
  }
  checkCycles(
    Object.keys(templates),
    (tid) => (templates[tid]?.use ? [{ target: templates[tid].use, location: config.at('templates', tid, 'use') }] : []),
    'DEPENDENCY_CYCLE',
    'Service templates form an inheritance cycle.',
  );

  const resolvedTemplates = new Map<string, Service>();
  const templateChains = new Map<string, string[]>();
  function resolveTemplate(tid: string): Service {
    const cached = resolvedTemplates.get(tid);
    if (cached) return cached;
    const spec = templates[tid];
    if (!spec) fail('INVALID_REFERENCE', 'Unknown template.', config.at('templates', tid));
    const chain = [tid];
    let merged = spec;
    if (spec.use) {
      const parent = resolveTemplate(spec.use);
      merged = mergeServiceSpecs(parent, spec);
      chain.push(...templateChains.get(spec.use) ?? []);
    } else {
      merged = { ...spec };
    }
    templateChains.set(tid, chain);
    resolvedTemplates.set(tid, merged);
    return merged;
  }
  for (const tid of Object.keys(templates)) resolveTemplate(tid);

  function instantiateService(serviceId: string, rawSpec: Service, atUse: () => SourceLocation): Instantiation {
    let spec = { ...rawSpec };
    let usedTemplates: string[] = [];
    if (spec.use !== undefined) {
      if (!Object.hasOwn(templates, spec.use)) {
        fail('INVALID_REFERENCE', `Unknown service template "${spec.use}".`, atUse());
      }
      const tpl = substituteSelfId(resolveTemplate(spec.use), serviceId);
      if (!isTemplate(tpl)) fail('INVALID_OVERLAY', 'The expanded service template is invalid.', atUse());
      usedTemplates = templateChains.get(spec.use) ?? [spec.use];
      spec = mergeServiceSpecs(tpl, spec);
    }
    return { spec, usedTemplates };
  }

  // 2. Expand top-level services.
  const topExpanded = new Map<string, Service>();
  const serviceOrigins = new Map<string, string[][]>(); // id -> Array<string[]> (ordered YAML lookup prefixes)
  for (const [id, raw] of entries(data.services)) {
    const { spec, usedTemplates } = instantiateService(id, raw, () => config.at('services', id, 'use'));
    topExpanded.set(id, spec);
    serviceOrigins.set(id, [
      ['services', id],
      ...usedTemplates.map((tid) => ['templates', tid]),
    ]);
  }

  // 3. Validate EVERY declared profile's templates, inputs, and job references up front.
  const declaredInputs = data.inputs ?? {};
  const declaredJobs = data.jobs ?? {};
  const profileExpandedMaps = new Map<string, Map<string, LocatedService>>(); // profileName -> Map<serviceId, { spec, origins }>
  const profileSpecs = new Map<string, ProfileSpec>();

  for (const [pName, pSpec] of entries(profiles)) {
    for (const inputId of Object.keys(pSpec.inputs ?? {})) {
      if (!Object.hasOwn(declaredInputs, inputId)) {
        fail('INVALID_INPUT', `Profile "${pName}" sets undeclared input "${inputId}".`, config.at('profiles', pName, 'inputs', inputId));
      }
    }
    for (const [idx, jobId] of (pSpec.jobs ?? []).entries()) {
      if (!Object.hasOwn(declaredJobs, jobId)) {
        fail('INVALID_PROFILE', `Profile "${pName}" selects unknown job "${jobId}".`, config.at('profiles', pName, 'jobs', idx));
      }
    }
    const positive = pSpec.services !== undefined;
    if (pSpec.services && !Array.isArray(pSpec.services)) {
      const map = new Map<string, LocatedService>();
      for (const [id, inlineRaw] of entries(pSpec.services)) {
        const { spec: inlineExpanded, usedTemplates } = instantiateService(
          id,
          inlineRaw,
          () => config.at('profiles', pName, 'services', id, 'use'),
        );
        const baseSpec = topExpanded.get(id);
        const merged = baseSpec ? mergeServiceSpecs(baseSpec, inlineExpanded) : inlineExpanded;
        const origins = [
          ['profiles', pName, 'services', id],
          ...usedTemplates.map((tid) => ['templates', tid]),
          ...(serviceOrigins.get(id) ?? []),
        ];
        map.set(id, { spec: merged, origins });
      }
      profileExpandedMaps.set(pName, map);
    }
    profileSpecs.set(pName, {
      name: pName,
      positive,
      directServices: positive ? (Array.isArray(pSpec.services) ? [...pSpec.services] : Object.keys(pSpec.services ?? {})) : null,
      directJobs: pSpec.jobs ? [...pSpec.jobs] : null,
      inputs: pSpec.inputs ?? {},
      routes: pSpec.routes ?? {},
    });
  }

  const effectiveProfile = requestedProfile ?? (defaultProfile ?? undefined);

  // 4. Assemble the unified services catalog for compilation:
  //    - Start with top-level services.
  //    - Overlay the effective profile's inline services (if any) so active overrides win.
  //    - Add any service declared exclusively in other profiles so the full catalog is statically validated.
  const unifiedServices = new Map(topExpanded);
  const unifiedOrigins = new Map(serviceOrigins);

  if (effectiveProfile !== undefined && profileExpandedMaps.has(effectiveProfile)) {
    for (const [id, { spec, origins }] of profileExpandedMaps.get(effectiveProfile) ?? []) {
      unifiedServices.set(id, spec);
      unifiedOrigins.set(id, origins);
    }
  }
  for (const [pName, map] of profileExpandedMaps) {
    if (pName === effectiveProfile) continue;
    for (const [id, { spec, origins }] of map) {
      if (!unifiedServices.has(id)) {
        unifiedServices.set(id, spec);
        unifiedOrigins.set(id, origins);
      }
    }
  }

  // 5. Desugar inline `route` and `check` from unifiedServices into `routes` and `checks`.
  const unifiedRoutes = { ...(data.routes ?? {}) };
  const routeOrigins = new Map(Object.keys(data.routes ?? {}).map((rid) => [rid, [['routes', rid]]]));
  const unifiedChecks = { ...(data.checks ?? {}) };
  const checkOrigins = new Map(Object.keys(data.checks ?? {}).map((cid) => [cid, [['checks', cid]]]));

  const strippedServices: Record<string, Service> = {};
  for (const [serviceId, spec] of unifiedServices) {
    const { route, check, ...cleanService } = spec;
    strippedServices[serviceId] = cleanService;
    const svcOrigins = unifiedOrigins.get(serviceId) ?? [['services', serviceId]];

    if (route !== undefined) {
      const list = Array.isArray(route) ? route : [route];
      list.forEach((item, idx) => {
        const { id: explicitId, ...rest } = item;
        const routeId = explicitId ?? (list.length === 1 ? serviceId : `${serviceId}-${idx + 1}`);
        const originPrefixes = svcOrigins.map((p) => (Array.isArray(route) ? [...p, 'route', String(idx)] : [...p, 'route']));
        if (Object.hasOwn(unifiedRoutes, routeId)) {
          const loc = resolveFromPrefixes(config, originPrefixes, []);
          fail('ROUTE_CONFLICT', `Duplicate route ID "${routeId}".`, loc);
        }
        unifiedRoutes[routeId] = { ...rest, target: serviceId };
        routeOrigins.set(routeId, originPrefixes);
      });
    }

    if (check !== undefined) {
      if (inlineCheck(check)) {
        const { id: explicitId, services: extraServices, ...rest } = check;
        const checkId = explicitId ?? serviceId;
        const originPrefixes = svcOrigins.map((p) => [...p, 'check']);
        if (Object.hasOwn(unifiedChecks, checkId)) {
          const loc = resolveFromPrefixes(config, originPrefixes, []);
          fail('INVALID_CHECK', `Duplicate check ID "${checkId}".`, loc);
        }
        const linkedServices = [...new Set([serviceId, ...(extraServices ?? [])])];
        unifiedChecks[checkId] = { ...rest, services: linkedServices };
        checkOrigins.set(checkId, originPrefixes);
      } else {
        for (const [subId, subSpec] of entries(check)) {
          const checkId = `${serviceId}-${subId}`;
          const originPrefixes = svcOrigins.map((p) => [...p, 'check', subId]);
          if (Object.hasOwn(unifiedChecks, checkId)) {
            const loc = resolveFromPrefixes(config, originPrefixes, []);
            fail('INVALID_CHECK', `Duplicate check ID "${checkId}".`, loc);
          }
          const linkedServices = [...new Set([serviceId, ...(subSpec.services ?? [])])];
          unifiedChecks[checkId] = { ...subSpec, services: linkedServices };
          checkOrigins.set(checkId, originPrefixes);
        }
      }
    }
  }

  // Sanitize `profiles` in expandedData so existing `planProfiles` sees clean profile entries alongside metadata.
  const expandedData = {
    ...data,
    services: strippedServices,
    ...(Object.keys(unifiedRoutes).length ? { routes: unifiedRoutes } : {}),
    ...(Object.keys(unifiedChecks).length ? { checks: unifiedChecks } : {}),
  };

  function resolveFromPrefixes(origConfig: Overlay, prefixes: string[][], subPath: Path): SourceLocation {
    for (const prefix of prefixes) {
      const found = lookupOriginalNode(origConfig, prefix, subPath);
      if (found) return found.keyLocation ?? found.location;
    }
    for (const prefix of prefixes) {
      const base = lookupOriginalNode(origConfig, prefix, []);
      if (base) return base.keyLocation ?? base.location;
    }
    return origConfig.at();
  }

  function locatePath(path: Path): SourceLocation {
    const [section, id] = path;
    const origins = section === 'services' ? unifiedOrigins : section === 'routes' ? routeOrigins
      : section === 'checks' ? checkOrigins : undefined;
    const prefixes = typeof id === 'string' ? origins?.get(id) : undefined;
    return prefixes ? resolveFromPrefixes(config, prefixes, path.slice(2)) : config.at(...path);
  }

  const ast = buildAstNode(expandedData, locatePath);
  function nodeAtExpanded(...keys: Path): YamlNode | undefined {
    let current = ast;
    for (const key of keys) {
      const next: YamlNode | undefined = current.kind === 'mapping' ? current.entries.get(String(key))
        : current.kind === 'sequence' ? current.items[Number(key)] : undefined;
      if (!next) return undefined;
      current = next;
    }
    return current;
  }

  const expandedConfig: Overlay = {
    ...config,
    data: expandedData,
    at: (...keys) => locatePath(keys),
    node: (...keys) => nodeAtExpanded(...keys) ?? config.node?.(...keys),
  };

  return {
    config: expandedConfig,
    effectiveProfile,
    defaultProfile,
    profileSpecs,
  };
}

/**
 * Computes the active workload IDs and selection provenance for a profile.
 *
 * For legacy delta profiles (`!profile.positive`), returns `null` so `isSelected()` applies unchanged.
 * For positive profiles (`profile.positive === true`), computes transitive required dependency closure
 * starting from `profile.directServices` (and `profile.directJobs`, or matching build/seed jobs).
 */
export function resolvePositiveSelection(profile: Pick<ProfileSpec, 'name' | 'positive' | 'directServices' | 'directJobs'>,
  plans: ReadonlyMap<string, SelectionNode>, jobSpecs: Readonly<Record<string, Job>> = {}): Selection | null {
  if (!profile?.positive) return null;
  const profileName = profile.name;
  const direct = new Set([...(profile.directServices ?? []), ...(profile.directJobs ?? [])]);
  const activeIds = new Set<string>();
  const requiredBy = new Map<string, Set<string>>(); // depId -> Set<rootOrUpstreamId>
  const queue: string[] = [];

  for (const id of direct) {
    const plan = plans.get(id);
    if (!plan || plan.run === 'exclude') continue;
    activeIds.add(id);
    queue.push(id);
  }

  function addDependency(depId: string, requesterId: string): void {
    const target = plans.get(depId);
    if (!target || target.run === 'exclude') return;
    if (!direct.has(depId)) {
      if (!requiredBy.has(depId)) requiredBy.set(depId, new Set());
      requiredBy.get(depId)?.add(requesterId);
    }
    if (!activeIds.has(depId)) {
      activeIds.add(depId);
      queue.push(depId);
    }
  }

  for (const currentId of queue) {
    const current = plans.get(currentId);
    if (!current) continue;
    if (current.run === 'fake' && current.replacement) {
      addDependency(current.replacement, currentId);
    }
    for (const edge of [...(current.dependencies ?? []), ...(current.references ?? [])]) {
      if (edge.required === false) continue;
      addDependency(edge.target, currentId);
      if (edge.effectiveTarget) addDependency(edge.effectiveTarget, currentId);
    }
    // If `profile.jobs` was not explicitly restricted, automatically pull in seed jobs targeting an active database.
    if (profile.directJobs === null) {
      for (const [jobId, spec] of entries(jobSpecs)) {
        if (spec.seed?.database === currentId) {
          addDependency(jobId, currentId);
        }
      }
    }
  }

  const provenance = new Map<string, Provenance>();
  for (const id of activeIds) {
    if (direct.has(id)) {
      provenance.set(id, { kind: 'profile', profile: profileName });
    } else {
      provenance.set(id, {
        kind: 'dependency',
        profile: profileName,
        requiredBy: [...(requiredBy.get(id) ?? [])].sort(),
      });
    }
  }

  return { activeIds, provenance };
}
