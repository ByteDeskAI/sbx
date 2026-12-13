import { readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { DiscoveryError } from '../errors.ts';
import { confinedPath, readText } from '../files.js';
import { mounts, ports, volumes } from './attachments.js';
import { environment, environmentFiles } from './environment.js';
import { boolean, command, fields, invalid, isExpression, items, string } from './fields.js';
import { decodeYaml } from './yaml.js';

const baseNames = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
const overrideNames = baseNames.map((name) => name.replace(/\.ya?ml$/, (extension) => `.override${extension}`));
const conditions = new Map([
  ['service_started', 'started'], ['service_healthy', 'healthy'],
  ['service_completed_successfully', 'completedSuccessfully'],
]);

async function composePath(root, specified) {
  if (specified === undefined) {
    const entries = new Set(await readdir(root));
    const candidates = baseNames.filter((name) => entries.has(name));
    if (candidates.length === 0) throw new DiscoveryError('COMPOSE_NOT_FOUND', 'No root Compose file was found.');
    candidates.push(...overrideNames.filter((name) => entries.has(name)));
    if (candidates.length > 1) {
      throw new DiscoveryError('COMPOSE_AMBIGUOUS', `Choose one Compose file explicitly. Found ${candidates.join(', ')}.`);
    }
    [specified] = candidates;
  }
  const candidate = resolve(root, specified);
  const location = { file: relative(root, candidate), line: 1, column: 1 };
  const file = await confinedPath(root, candidate, 'file', location);
  if ([candidate, file].some((path) => /^\.env(?:\.|$)/i.test(basename(path)))) {
    throw new DiscoveryError('UNSUPPORTED_COMPOSE', 'A dotenv file cannot be used as Compose source.', location);
  }
  return file;
}

function localBuildPath(node, label) {
  const path = string(node, label);
  if (!path || isAbsolute(path) || /^(?:[\w+.-]+:|git@)|\\/.test(path)) {
    invalid(node, 'Build paths must be local and relative.', 'UNSUPPORTED_COMPOSE');
  }
  return path;
}

async function buildDescriptor(node, root, base) {
  const spec = node.kind === 'scalar' ? new Map([['context', node]]) : fields(node, 'build', ['context', 'dockerfile'], true);
  const entry = spec.get('context');
  const context = entry ? localBuildPath(entry, 'Build context') : '.';
  const dockerfile = spec.get('dockerfile');
  const deferred = (path) => isExpression(path) || path.includes('$$');
  let contextPath;
  const result = { context };
  // Without a root the document is read as text only, and paths stay as written.
  if (root && !deferred(context)) {
    contextPath = await confinedPath(root, resolve(base, context), 'directory', entry?.keyLocation ?? node.location);
    result.context = relative(root, contextPath) || '.';
  }
  if (dockerfile) {
    const path = localBuildPath(dockerfile, 'Dockerfile');
    result.dockerfile = contextPath && !deferred(path)
      ? relative(root, await confinedPath(root, resolve(contextPath, path), 'file', dockerfile.keyLocation))
      : path;
  }
  return result;
}

function dependencies(node) {
  if (!node) return [];
  if (node.kind === 'sequence') {
    return node.items.map((entry) => ({
      target: string(entry, 'Dependency ID'), condition: 'started', required: true, restart: false, location: entry.location,
    }));
  }
  return Array.from(fields(node, 'depends_on'), ([target, entry]) => {
    const spec = fields(entry, 'dependency', ['condition', 'required', 'restart']);
    const when = spec.get('condition');
    const value = when ? string(when, 'Dependency condition') : 'service_started';
    if (!conditions.has(value) && !isExpression(value)) invalid(when, 'Unsupported dependency condition.');
    return {
      target, condition: conditions.get(value) ?? value,
      required: boolean(spec.get('required'), 'Dependency required', true),
      restart: boolean(spec.get('restart'), 'Dependency restart', false), location: entry.keyLocation,
    };
  });
}

const healthTimes = new Map([
  ['interval', 'interval'], ['timeout', 'timeout'], ['start_period', 'startPeriod'], ['start_interval', 'startInterval'],
]);

function healthcheck(node) {
  const spec = fields(node, 'healthcheck', ['test', ...healthTimes.keys(), 'retries', 'disable'], true);
  const result = {};
  if (spec.has('test')) {
    const test = spec.get('test');
    const value = command(test, 'Healthcheck test');
    if (value === null || (Array.isArray(value) && !['NONE', 'CMD', 'CMD-SHELL'].includes(value[0]) && !isExpression(value[0]))) {
      invalid(test, 'A healthcheck needs a test command or NONE.');
    }
    result.test = value;
  }
  for (const [field, name] of healthTimes) {
    if (spec.has(field)) result[name] = string(spec.get(field), `Healthcheck ${field}`);
  }
  if (spec.has('retries')) {
    const retries = spec.get('retries');
    if (!isExpression(retries.value) && !(Number.isSafeInteger(retries.value) && retries.value >= 0)) {
      invalid(retries, 'Healthcheck retries must be a nonnegative integer.');
    }
    result.retries = retries.value;
  }
  if (spec.has('disable')) result.disabled = boolean(spec.get('disable'), 'Healthcheck disable');
  return result;
}

async function workload(id, node, root, base) {
  const spec = fields(node, 'service', [
    'image', 'build', 'command', 'entrypoint', 'profiles', 'ports', 'depends_on', 'healthcheck',
    'volumes', 'environment', 'env_file',
  ], true);
  if (!/^[\w.-]+$/.test(id)) invalid(node, 'Invalid workload ID.');
  if (!spec.has('image') && !spec.has('build')) invalid(node, 'A service needs an image or build context.');
  const result = {
    id, role: 'long-running', location: node.keyLocation,
    profile: { anyOf: items(spec.get('profiles'), 'profiles').map((entry) => string(entry, 'Profile')) },
    ports: ports(spec.get('ports')),
    dependencies: dependencies(spec.get('depends_on')),
    storage: mounts(spec.get('volumes')),
    environment: environment(spec.get('environment'), id),
    environmentFiles: environmentFiles(spec.get('env_file')),
  };
  if (spec.has('image')) {
    const image = spec.get('image');
    result.image = string(image, 'Image');
    if (!result.image.trim()) invalid(image, 'An image reference must be nonempty.');
  }
  if (spec.has('build')) result.build = await buildDescriptor(spec.get('build'), root, base);
  if (spec.has('command')) result.command = command(spec.get('command'), 'Command');
  if (spec.has('entrypoint')) result.entrypoint = command(spec.get('entrypoint'), 'Entrypoint');
  if (spec.has('healthcheck')) result.health = healthcheck(spec.get('healthcheck'));
  return result;
}

export async function readCompose(root, specified, options) {
  const path = await composePath(root, specified);
  const file = relative(root, path);
  const location = { file, line: 1, column: 1 };
  return parseCompose(await readText(path, 512 * 1024, location), file, options, root, dirname(path));
}

/** Reads Compose text that is already in memory. With no root it checks no build path on disk. */
export async function parseCompose(text, file, options, root, base) {
  const document = decodeYaml(text, file, options);
  const spec = fields(document, 'root Compose', ['version', 'name', 'services', 'volumes'], true);
  if (!spec.has('services')) invalid(document, 'Compose needs a services mapping.');
  const workloads = [];
  for (const [id, entry] of fields(spec.get('services'), 'services')) {
    workloads.push(await workload(id, entry, root, base));
  }
  const source = { kind: 'compose', path: file };
  if (spec.has('name')) source.name = string(spec.get('name'), 'Compose project name');
  return { source, workloads, storage: volumes(spec.get('volumes')) };
}
