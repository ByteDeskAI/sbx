import type { SourceLocation } from '../errors.ts';
import type { Options } from '../plugins/provider.ts';
import type { Tree } from '../tree.ts';
import type { Overlay } from './config.ts';
import type { Classification, Edge, Locate, Origin, PlanInventory, Profile, Profiles, SourceRow } from './contracts.ts';
import type { ProfileSpec } from './expand.ts';
import type { Build, Endpoint, Needs, Service } from './overlay.ts';
type InventoryResult = [PlanInventory, Map<string, Origin>];
interface LocalBuild { context: string; dockerfile: string | undefined }
import { environment } from '../compose/environment.ts';
import { relative, resolve } from 'node:path';
import { isExpression } from '../compose/fields.ts';
import { inventoryVersion } from '../inventory.ts';
import { readSource } from '../sources/index.ts';
import { detectedVersion, entries, fail, own, projectPath } from './config.ts';

const nonLiteral = (value: unknown) => isExpression(value) || (typeof value === 'string' && value.includes('$$'));

export function needList(needs: Needs = [], at: (index: number) => SourceLocation): Edge[] {
  const targets = new Set();
  return needs.map((value, index) => {
    const location = at(index);
    const { target, condition = 'started', required = true } = typeof value === 'string' ? { target: value } : value;
    if (targets.has(target)) fail('INVALID_DEPENDENCY', 'A dependency target is declared more than once.', location);
    targets.add(target);
    return { target, condition, required, restart: false, location };
  });
}

// A detected overlay holds no `workload` block: the service entry is the whole declaration.
function localWorkload(id: string, config: Overlay): SourceRow {
  const spec = own(config.data.services, id)?.workload;
  if (!spec) {
    const location = config.at('services', id);
    return {
      id, role: 'long-running', location, profile: { anyOf: [] }, ports: [], dependencies: [], storage: [], environment: [],
      environmentFiles: [],
    };
  }
  const at: Locate = (...keys) => config.at('services', id, 'workload', ...keys);
  const node = config.node?.('services', id, 'workload');
  const env = node?.kind === 'mapping' ? node.entries.get('env') : undefined;
  const dependencies = needList(spec.needs, (index) => at('needs', index));
  const result: SourceRow = {
    id,
    role: spec.role ?? 'long-running',
    location: at(),
    profile: { anyOf: spec.profiles ?? [] },
    ports: spec.endpoint ? [{ target: spec.endpoint.port, protocol: spec.endpoint.protocol ?? 'tcp', location: at('endpoint') }] : [],
    dependencies,
    storage: (spec.storage ?? []).map((mount, index) => ({ ...mount, kind: 'volume', location: at('storage', index) })),
    environment: environment(env, id),
    environmentFiles: [],
  };
  if (spec.argv !== undefined) result.command = spec.argv;
  if (spec.cwd !== undefined) result.cwd = spec.cwd;
  if (spec.build !== undefined) result.build = spec.build;
  if (spec.image !== undefined) result.image = spec.image;
  if (spec.probe !== undefined) result.health = spec.probe;
  return result;
}

export async function createInventory(tree: Tree, config: Overlay, requestedCompose: string | undefined,
  plugins: Options): Promise<InventoryResult> {
  const { source, services, jobs } = config.data;
  if (requestedCompose !== undefined && source) {
    fail('INVALID_ARGUMENT', 'Choose the Compose source through the overlay or --compose.', config.at('source'));
  }
  if (source?.kind === 'compose' && source.path !== undefined) {
    await projectPath(tree.root, source.path, 'file', config.at('source', 'path'));
  }
  // A detected overlay (or a v1alpha2 self-contained overlay) declares every workload itself.
  const detected = source?.kind === 'detected';
  const selfContained = detected || (config.version === detectedVersion && source?.kind === 'overlay');
  const discovered = await readSource(tree.root, {
    kind: source?.kind === 'detected' ? 'overlay' : source?.kind ?? 'compose', path: requestedCompose ?? source?.path,
    ...(source?.reader && { reader: source.reader }),
     ...(config.file && { configFile: config.file }), ...(source && { location: config.at('source') }),
  }, { redactErrors: true, plugins });
  const workloads: SourceRow[] = [...discovered.workloads];
  const ids = new Set(workloads.map(({ id }) => id));
  const origins = new Map<string, Origin>(workloads.map(({ id }) => [id, 'compose']));
  for (const [id, service] of entries(services)) {
    if (service.workload || selfContained) {
      if (ids.has(id)) fail('WORKLOAD_COLLISION', 'A workload declaration must use an unused ID.', config.at('services', id, 'workload'));
      ids.add(id);
      workloads.push(localWorkload(id, config));
      origins.set(id, 'overlay');
    } else if (!ids.has(id)) {
      fail('STALE_SELECTOR', 'A service override no longer matches a workload.', config.at('services', id));
    }
  }
  for (const [id, spec] of entries(jobs)) {
    const at: Locate = (...keys) => config.at('jobs', id, ...keys);
    if (ids.has(id)) fail('WORKLOAD_COLLISION', 'A job must use an unused workload ID.', at());
    ids.add(id);
    origins.set(id, 'job');
    const node = config.node?.('jobs', id);
    const env = node?.kind === 'mapping' ? node.entries.get('environment') : undefined;
    workloads.push({
      id, role: 'job', location: at(), profile: { anyOf: [] }, ports: [],
      dependencies: needList(spec.needs, (index) => at('needs', index)),
      storage: [], environment: environment(env, id), environmentFiles: [], ...(spec.argv && { command: spec.argv }),
    });
  }
  if (selfContained) declareRuleKeys(config, workloads);
  return [{ version: inventoryVersion, tree, ...discovered, workloads,
    source: detected ? { ...discovered.source, kind: 'detected' } : discovered.source }, origins];
}

// A detected workload has no source that lists its environment keys. The keys its rules bind or
// generate are the declaration, so each becomes a row for the rule to decide.
function declareRuleKeys(config: Overlay, workloads: SourceRow[]): void {
  const byId = new Map(workloads.map((workload) => [workload.id, workload]));
  for (const [index, spec] of (config.data.environment ?? []).entries()) {
    const ids = typeof spec.services === 'string' ? [spec.services] : Array.isArray(spec.services) ? spec.services : spec.services.workloads;
    for (const action of ['bind', 'generate'] as const) {
      for (const key of Object.keys(spec[action] ?? {})) {
        for (const workload of ids.map((id) => byId.get(id)).filter((item) => item !== undefined)) {
          if (workload.environment.some((row) => row.key === key)) continue;
          workload.environment.push({
            workload: workload.id, key, kind: 'missing', location: config.at('environment', index, action, key),
            origin: { kind: 'detected' },
          });
        }
      }
    }
  }
}

// The one host path a container can be given. It must be a real directory of the tree at its own
// path: a link anywhere on the way could point the mount at another place after review.
export async function treeMount(root: string, path: string, location: SourceLocation): Promise<string> {
  const canonical = await projectPath(root, path, 'directory', location);
  if (canonical !== (relative(root, resolve(root, path)) || '.')) {
    fail('UNSAFE_MOUNT', 'A mounted directory cannot be, or be reached through, a link.', location);
  }
  return canonical;
}

export function planProfiles(config: Overlay, inventory: PlanInventory, requested?: string,
  profileSpecs: ReadonlyMap<string, ProfileSpec> = new Map()): Profiles {
  const sourceProfiles = new Set(inventory.workloads.flatMap(({ profile }) => profile.anyOf));
  const ids = new Set(inventory.workloads.map(({ id }) => id));
  const profiles = new Map<string | null, Profile>([[null, { sourceProfiles: [], include: [], omit: [] }]]);
  for (const name of sourceProfiles) {
    if (nonLiteral(name)) fail('UNRESOLVED_SOURCE', 'Source profile selection must be literal.', inventory.workloads.find((row) => row.profile.anyOf.includes(name))?.location);
    profiles.set(name, { name, sourceProfiles: [name], include: [], omit: [] });
  }
  for (const [name, spec] of entries(config.data.profiles)) {
    const at: Locate = (...keys) => config.at('profiles', name, ...keys);
    const meta = profileSpecs.get(name);
    if (meta?.positive) {
      for (const [index, id] of (meta.directServices ?? []).entries()) {
        if (!ids.has(id)) {
          fail('INVALID_PROFILE', 'Unknown profile workload.', Array.isArray(spec.services) ? at('services', index) : at('services', id));
        }
      }
      profiles.set(name, {
        name, sourceProfiles: [], include: [], omit: [], routes: spec.routes ?? {},
        positive: true, directServices: meta.directServices, directJobs: meta.directJobs, inputs: meta.inputs,
        activeIds: null, provenance: null,
      });
      continue;
    }
    for (const [index, source] of (spec.sourceProfiles ?? []).entries()) {
      if (!sourceProfiles.has(source)) fail('INVALID_PROFILE', 'Unknown source profile.', at('sourceProfiles', index));
    }
    for (const field of ['include', 'omit'] as const) {
      for (const [index, id] of (spec[field] ?? []).entries()) {
        if (!ids.has(id)) fail('INVALID_PROFILE', 'Unknown profile workload.', at(field, index));
      }
    }
    if (spec.include?.some((id) => spec.omit?.includes(id))) {
      fail('INVALID_PROFILE', 'A workload cannot be both explicitly included and omitted.', at());
    }
    profiles.set(name, { name, sourceProfiles: [], include: [], omit: [], inputs: meta?.inputs ?? {}, ...spec });
  }
  const selected = profiles.get(requested ?? null);
  if (!selected) fail('INVALID_PROFILE', 'Unknown run profile.', config.at('profiles'));
  return { selected, profiles };
}

export function isSelected(workload: SourceRow, profile: Profile): boolean {
  const { id, profile: { anyOf } } = workload;
  if (profile?.positive) {
    if (profile.activeIds) return profile.activeIds.has(id);
    return Boolean(profile.directServices?.includes(id) || profile.directJobs?.includes(id));
  }
  if (profile.omit.includes(id)) return false;
  return profile.include.includes(id) || anyOf.length === 0 || anyOf.some((name) => profile.sourceProfiles.includes(name));
}

function rewrittenNeeds(overlay: Service, original: Edge[], at: Locate): Edge[] {
  const field = overlay.replaceNeeds !== undefined ? 'replaceNeeds' : 'needs';
  const override = overlay[field];
  if (override === undefined) return original;
  const replacement = needList(override, (index) => at(field, index));
  if (field === 'replaceNeeds') return replacement;
  return [...new Map([...original, ...replacement].map((edge) => [edge.target, edge])).values()];
}

function validateSourceLiteral(value: unknown, location: SourceLocation): void {
  for (const item of Array.isArray(value) ? value : [value]) {
    if (isExpression(item)) fail('UNRESOLVED_SOURCE', 'Replace the unresolved Compose field in the overlay.', location);
  }
}

function imageName(value: string, location: SourceLocation): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(value) || value.includes('://')) {
    fail('INVALID_IMAGE', 'Use a literal image name with an optional tag or digest.', location);
  }
  return value;
}

async function localBuild(root: string, raw: Build, at: Locate): Promise<LocalBuild> {
  const spec = typeof raw === 'string' ? { context: raw } : raw;
  const context = await projectPath(root, spec.context, 'directory', at('context'));
  const dockerfile = spec.dockerfile
    ? await projectPath(root, spec.dockerfile, 'file', at('dockerfile'))
    : undefined;
  return { context, dockerfile };
}

function publications(source: SourceRow['ports'], endpoint: Endpoint | undefined, location: SourceLocation): Classification['ports'] {
  if (endpoint) {
    if (typeof endpoint.port !== 'number') fail('INVALID_ATTACHMENT', 'A container target port must be a fixed number.', location);
    return [{
      target: endpoint.port, protocol: endpoint.protocol ?? 'tcp', bind: endpoint.bind ?? '127.0.0.1',
      appProtocol: endpoint.scheme, published: 'auto', location,
    }];
  }
  return source.map((port) => {
    if (!('target' in port)) fail('UNRESOLVED_SOURCE', 'Port declarations must be concrete before planning.', port.location);
    if (port.hostIp !== undefined && !['127.0.0.1', '::1'].includes(port.hostIp)) {
      fail('UNSAFE_ATTACHMENT', 'Explicit host addresses must be loopback. Override the endpoint to request a loopback publication.', port.location);
    }
    if (port.target === undefined || nonLiteral(port.target) || nonLiteral(port.published) ||
        nonLiteral(port.appProtocol) || nonLiteral(port.name) || nonLiteral(port.mode)) {
      fail('UNRESOLVED_SOURCE', 'Port declarations must be concrete before planning.', port.location);
    }
    if (port.mode === 'ingress') fail('UNSAFE_ATTACHMENT', 'Ingress publication is unsupported.', port.location);
    const { target, protocol, appProtocol, name } = port;
    return { target, protocol, appProtocol, name, bind: port.hostIp ?? '127.0.0.1', published: 'auto', location: port.location };
  });
}

type Mount = SourceRow['storage'][number];
function literalVolume(mount: Mount): mount is Extract<Mount, { kind: 'volume' }> & { readOnly?: boolean; noCopy?: boolean } {
  return mount.kind === 'volume' && typeof mount.readOnly !== 'string' && typeof mount.noCopy !== 'string';
}

function volumes(source: SourceRow['storage'], declared?: ReadonlySet<string>): Classification['storage'] {
  const targets = new Set();
  return source.map((mount) => {
    if (!literalVolume(mount) || nonLiteral(mount.source) || nonLiteral(mount.target) || nonLiteral(mount.readOnly) ||
        nonLiteral(mount.noCopy) || !/^\/[^\x00-\x1f]*$/.test(mount.target) ||
        mount.target.split('/').some((part) => part === '.' || part === '..')) {
      fail('UNSAFE_ATTACHMENT', 'Use a literal named volume and absolute mount target.', mount.location);
    }
    const target = mount.target.replace(/\/+$/g, '').replace(/\/+/g, '/');
    if (!target || targets.has(target) || /^\/var\/run\/(?:docker|podman)\.sock(?:\/|$)/.test(target)) {
      fail('UNSAFE_ATTACHMENT', 'The volume target is reserved or duplicated.', mount.location);
    }
    if (declared && !declared.has(mount.source)) fail('INVALID_ATTACHMENT', 'The named volume is undeclared.', mount.location);
    targets.add(target);
    const { lifecycle = 'run', ...binding } = mount;
    if (lifecycle === 'persistent') {
      if (mount.noCopy === false) fail('INVALID_ATTACHMENT', 'Persistent storage requires noCopy.', mount.location);
      return { ...binding, target, lifetime: lifecycle, noCopy: true };
    }
    return { ...binding, target, lifetime: 'run' };
  });
}

const runtimeFields = ['argv', 'cwd', 'image', 'imageSource', 'build', 'endpoint', 'storage', 'probe', 'watch', 'outputs', 'addEnv',
  'engineOptions', 'mount'];
const nativeOnly = ['cwd', 'watch'];
const containerOnly = ['image', 'imageSource', 'build', 'storage', 'mount'];

export async function classifyWorkload(workload: SourceRow, origin: Origin, config: Overlay,
  defaults: string, tree: Tree, declaredVolumes: ReadonlySet<string>): Promise<Classification> {
  const { id, location, role } = workload;
  const overlay = own(config.data.services, id) ?? {};
  const job = origin === 'job' ? own(config.data.jobs, id) : undefined;
  const base = overlay.workload ?? {};
  const at: Locate = (...keys) => config.at('services', id, ...keys);
  const from: Classification['locations'] = (field, ...keys) => {
    if (job) return config.at('jobs', id, field, ...keys);
    if (Object.hasOwn(overlay, field)) return at(field, ...keys);
    if (Object.hasOwn(base, field)) return at('workload', field, ...keys);
    return location;
  };
  if (job?.seed && Object.keys(overlay).length) {
    fail('INVALID_RUNNER_FIELD', 'Configure the seed job in the jobs block.', at());
  }
  const defaultRun = defaults === 'compose-local' && origin === 'compose' ? 'container' : undefined;
  const run = overlay.run ?? (job?.seed ? 'seed' : job ? 'native' : defaultRun);
  const result: Classification = {
    id, role, run, location,
    rule: overlay.run ? { priority: 'exact', location: at('run') }
      : run ? { priority: 'default', name: job ? 'job' : defaults, location } : undefined,
    dependencies: rewrittenNeeds(overlay, workload.dependencies, at),
    ports: [], storage: [], environment: [], replaced: [],
    reason: overlay.reason, replacement: overlay.replacement,
    locations: from, origin,
  };
  if (run === 'seed') return { ...result, outputs: {} };
  if (!run) return result;
  const fields = run === 'native' ? containerOnly : run === 'container' ? nativeOnly : runtimeFields;
  for (const field of fields) {
    if (Object.hasOwn(overlay, field)) fail('INVALID_RUNNER_FIELD', 'The field is incompatible with the selected runner.', at(field));
    if (Object.hasOwn(base, field) && ['native', 'container'].includes(run)) {
      fail('INVALID_RUNNER_FIELD', 'The workload field is incompatible with the selected runner.', from(field));
    }
  }
  if (run === 'fake' || run === 'exclude') return result;

  const pick = <K extends keyof Service, T>(field: K, source: T): Service[K] | T => {
    if (Object.hasOwn(overlay, field)) {
      if (source !== undefined) result.replaced.push({ field, location: at(field) });
      return overlay[field];
    }
    return source;
  };
  if (overlay.replaceNeeds !== undefined) result.replaced.push({ field: 'needs', location: at('replaceNeeds') });
  const argv = pick('argv', workload.command);
  result.argvForm = origin === 'compose' && overlay.argv === undefined && run === 'container' ? 'compose' : 'argv';
  const probe = pick('probe', workload.health);
  pick('endpoint', base.endpoint ?? (workload.ports.length ? workload.ports : undefined));
  const endpoint = overlay.endpoint ?? base.endpoint;
  result.probe = probe;
  result.outputs = overlay.outputs ?? {};
  if (origin === 'compose') {
    if (overlay.argv === undefined && run === 'container') validateSourceLiteral(argv, location);
    if (run === 'container') {
      validateSourceLiteral(workload.entrypoint, location);
      result.entrypoint = workload.entrypoint;
    }
    if (overlay.probe === undefined && probe && run === 'container') {
      for (const field of Object.values(probe)) validateSourceLiteral(field, location);
    }
  }

  if (run === 'native') {
    result.argv = overlay.argv ?? job?.argv ?? base.argv;
    if (!result.argv) fail('MISSING_RUNNER_INPUT', 'A native workload needs explicit argv.', from('argv'));
    const cwd = pick('cwd', job?.cwd ?? base.cwd) ?? '.';
    result.cwd = await projectPath(tree.root, cwd, 'directory', from('cwd'));
    if (endpoint) {
      result.endpoint = { bind: '127.0.0.1', scheme: 'http', protocol: 'tcp', ...endpoint };
    }
    result.probe = overlay.probe ?? base.probe;
    result.watch = [];
    for (const [index, path] of (overlay.watch ?? []).entries()) {
      result.watch.push(await projectPath(tree.root, path, 'path', from('watch', index), { future: true }));
    }
    if (origin === 'compose') {
      for (const [field, value] of [['image', workload.image], ['build', workload.build], ['ports', workload.ports.length],
        ['storage', workload.storage.length], ['probe', workload.health], ['entrypoint', workload.entrypoint]] as const) {
        if (value !== undefined && value !== 0 && !result.replaced.some((entry) => entry.field === field)) {
          result.replaced.push({ field, location: at('run') });
        }
      }
    }
    return result;
  }
  result.argv = argv;
  const image = pick('image', workload.image);
  const build = pick('build', workload.build);
  if (image !== undefined) {
    if (origin === 'compose' && overlay.image === undefined) validateSourceLiteral(image, location);
    result.image = imageName(image, from('image'));
  }
  if (build !== undefined) {
    if (origin === 'compose' && overlay.build === undefined) {
      for (const value of Object.values(build)) {
        if (nonLiteral(value)) fail('UNRESOLVED_SOURCE', 'Replace the unresolved Compose build path.', location);
      }
      result.build = build;
    } else {
      result.build = await localBuild(tree.root, build, (...keys) => from('build', ...keys));
    }
  }
  if (!result.image && !result.build) fail('MISSING_RUNNER_INPUT', 'A container workload needs an image or build.', location);
  // `preloaded` is the default source, so naming it changes nothing. Any other name is an image plug-in,
  // which the compiler looks up on this machine.
  if (overlay.imageSource !== undefined && overlay.imageSource !== 'preloaded') {
    // A built image with the tree mounted over it is a mix nobody reviewed as one thing, so it is refused.
    if (!result.image || result.build || overlay.mount) {
      fail('INVALID_RUNNER_FIELD', 'An image source supplies `image`. Name the image and leave `build` and `mount` out.',
        at('imageSource'));
    }
    result.imageSource = { source: overlay.imageSource };
  }
  result.ports = publications(workload.ports, base.endpoint || overlay.endpoint ? endpoint : undefined, from('endpoint'));
  pick('storage', base.storage ?? (workload.storage.length ? workload.storage : undefined));
  const storage = overlay.storage ?? base.storage;
  result.storage = storage
    ? volumes(storage.map((mount, index) => ({ kind: 'volume', ...mount, location: from('storage', index) })))
    : volumes(workload.storage, declaredVolumes);
  if (overlay.mount) {
    const { path, target } = overlay.mount;
    if (result.build || result.storage.some((volume) => volume.target === target || volume.target.startsWith(target + '/'))) {
      fail('UNSAFE_MOUNT', 'A tree mount needs a local image and a target that holds no volume.', at('mount'));
    }
    // Always read-only. The overlay has no field that could ask for more.
    result.mount = { kind: 'tree', path: await treeMount(tree.root, path, at('mount', 'path')), target, readOnly: true,
      location: at('mount') };
  }
  return result;
}
