import type { Detector, Contribution } from '../port.ts';
import type { Content } from '../text.ts';
import type { Draft } from '../facts.ts';
import { fact } from '../facts.ts';
import { frameworkFor, plainVersion, pythonName, serviceFor } from '../hints.ts';
import { basename, dirname, eachFile, invalidFile, isObject, keyLine, lines, parseJson, parseToml, workloadId } from '../text.ts';

const configured = (item: Draft): Contribution => ({ ...item, tier: 'configured' });
const inferred = (item: Draft): Contribution => ({ ...item, tier: 'inferred' });

// A dependency can name a framework, which is a setting, or a client library, which only suggests
// a backing service. Each is reported once per file.
function dependencyHints(ecosystem: string, file: Content) {
  const seen = new Set<string>();
  return (name: string | undefined, line: number, quote?: string) => {
    if (!name) return [];
    const facts: Contribution[] = [];
    const framework = frameworkFor(ecosystem, name);
    const service = serviceFor(ecosystem, name);
    if (framework && !seen.has('f:' + framework)) facts.push(configured(fact('framework', { framework }, file, line, quote)));
    if (service && !seen.has('s:' + service)) facts.push(inferred(fact('service-need', { service }, file, line, quote)));
    seen.add('f:' + framework).add('s:' + service);
    return facts;
  };
}

const runtime = (name: string, version: unknown, file: Content, line = 1, quote?: string) =>
  configured(fact('runtime-version', { runtime: name, version: plainVersion(version) }, file, line, quote));

const scriptKinds = [['start-command', ['dev', 'start']], ['test-command', ['test']], ['build-command', ['build']]] as const;

function packageJson(file: Content, app: string | undefined) {
  const data = parseJson(file);
  if (!isObject(data)) throw invalidFile(file, 1, 'Expected a JSON object.');
  const { text } = file;
  const folder = dirname(file.path);
  const workload = workloadId(folder, app);
  const facts: Contribution[] = [];
  const declared = typeof data['packageManager'] === 'string' ? data['packageManager'] : '';
  const [, manager, managerVersion] = /^([a-z]+)@(\d[\w.-]*)/.exec(declared) ?? [];
  if (manager) {
    facts.push(configured(fact('package-manager', { ecosystem: 'node', manager, version: managerVersion }, file,
      keyLine(text, 'packageManager'), `"packageManager": "${manager}@${managerVersion}"`)));
  }
  const node = isObject(data['engines']) && typeof data['engines']['node'] === 'string' ? data['engines']['node'] : undefined;
  facts.push(runtime('node', node, file, node ? keyLine(text, 'node', 'engines') : 1, node && `"node": "${node}"`));

  const scripts: import('../../compose/yaml.ts').DataObject = isObject(data['scripts']) ? data['scripts'] : {};
  for (const [kind, names] of workload ? scriptKinds : []) {
    const name = names.find((candidate) => typeof scripts[candidate] === 'string' && String(scripts[candidate]).trim());
    if (!name || /no test specified/.test(String(scripts[name]))) continue;
    const line = keyLine(text, name, 'scripts');
    if (kind === 'start-command') facts.push(configured(fact('workload', { workload, path: folder }, file, line)));
    const command = `${manager ?? 'npm'} run ${name}`;
    facts.push(configured(fact(kind, { workload, command }, file, line, `"${name}": "${scripts[name]}"`)));
  }

  const hints = dependencyHints('node', file);
  for (const section of ['dependencies', 'devDependencies']) {
    for (const name of Object.keys(isObject(data[section]) ? data[section] : {})) {
      facts.push(...hints(name, keyLine(text, name, section), `"${name}" in ${section}`));
    }
  }
  return facts;
}

const pythonManagers = ['poetry', 'uv', 'pdm', 'hatch'];

function pyproject(file: Content) {
  const rows = parseToml(file);
  const hints = dependencyHints('python', file);
  const version = rows.find(({ table, key }) => (table === 'project' && key === 'requires-python') ||
    (table === 'tool.poetry.dependencies' && key === 'python'));
  const facts = [runtime('python', version?.value, file, version?.line, version && `${version.key} = "${version.value}"`)];
  const manager = pythonManagers
    .map((name) => rows.find(({ table }) => table === `tool.${name}` || table.startsWith(`tool.${name}.`))).find(Boolean);
  if (manager) {
    facts.push(configured(fact('package-manager', { ecosystem: 'python', manager: manager.table.split('.')[1] }, file, manager.line,
      `[${manager.table}]`)));
  }
  for (const { table, key, value, line } of rows) {
    if (table === 'project' && key === 'dependencies' && Array.isArray(value)) {
      for (const item of value) facts.push(...hints(pythonName(item.value), item.line, item.value));
    } else if (table === 'tool.poetry.dependencies' && key && key !== 'python') {
      facts.push(...hints(pythonName(key), line, key));
    }
  }
  return facts;
}

function requirements(file: Content) {
  const hints = dependencyHints('python', file);
  return [runtime('python', undefined, file), ...lines(file.text).filter(({ text }) => /^[A-Za-z0-9]/.test(text))
    .flatMap(({ text, line }) => hints(pythonName(text), line, text.split(/\s+#/)[0]))];
}

function goMod(file: Content) {
  const hints = dependencyHints('go', file);
  const facts: Contribution[] = [];
  for (const { text, line } of lines(file.text)) {
    const [, version] = /^go\s+(\d+(?:\.\d+){1,2})\b/.exec(text) ?? [];
    const [, module] = /^(?:require\s+)?([\w.~-]+\.[\w.~-]+(?:\/[\w.~-]+)*)\s+v\d/.exec(text) ?? [];
    if (version) facts.push(runtime('go', version, file, line, text));
    if (module) facts.push(...hints(module, line, text));
  }
  return facts.some(({ kind }) => kind === 'runtime-version') ? facts : [runtime('go', undefined, file), ...facts];
}

function gemfile(file: Content) {
  const hints = dependencyHints('ruby', file);
  const facts: Contribution[] = [];
  for (const { text, line } of lines(file.text)) {
    const [, version] = /^ruby\s+["']([^"']+)["']/.exec(text) ?? [];
    const [, gem] = /^gem\s+["']([^"']+)["']/.exec(text) ?? [];
    if (version) facts.push(runtime('ruby', version, file, line, text));
    if (gem) facts.push(...hints(gem, line, text));
  }
  return facts.some(({ kind }) => kind === 'runtime-version') ? facts : [runtime('ruby', undefined, file), ...facts];
}

const cargoTables = /^(?:workspace\.)?(?:dev-|build-)?dependencies$/;

function cargo(file: Content) {
  const rows = parseToml(file);
  const hints = dependencyHints('rust', file);
  const version = rows.find(({ table, key }) => table === 'package' && key === 'rust-version');
  const facts = [runtime('rust', version?.value, file, version?.line, version && `rust-version = "${version.value}"`)];
  for (const { table, key, line } of rows) {
    const [, named] = /^(?:workspace\.)?(?:dev-|build-)?dependencies\.(.+)$/.exec(table) ?? [];
    if (key && cargoTables.test(table)) facts.push(...hints(key, line, key));
    else if (!key && named) facts.push(...hints(named, line, `[${table}]`));
  }
  return facts;
}

const readers: Record<string, typeof packageJson> = {
  'package.json': packageJson, 'pyproject.toml': pyproject, 'requirements.txt': requirements, 'go.mod': goMod, Gemfile: gemfile,
  'Cargo.toml': cargo,
};

// Manifests are settings: scripts, runtime versions and frameworks are `configured`. A client
// library among the dependencies only suggests a service, so that fact is `inferred`.
export const manifestDetector: Detector = {
  type: 'package-manifests',
  tiers: ['configured', 'inferred'],
  scope: 'app',
  files: Object.keys(readers),
  detect: ({ files, app, warn }) => eachFile(files, warn, (file) => readers[basename(file.path)]?.(file, app) ?? []),
};
