import type { Detector, Lookup, Contribution } from '../port.ts';
import type { Content } from '../text.ts';
import type { Draft } from '../facts.ts';
import type { YamlNode } from '../../compose/yaml.ts';
import { decodeYaml } from '../../compose/yaml.ts';
import { fact } from '../facts.ts';
import { plainVersion, runtimeOfImage } from '../hints.ts';
import { eachFile } from '../text.ts';

const declared = (item: Draft): Contribution => ({ ...item, tier: 'declared' });
const configured = (item: Draft): Contribution => ({ ...item, tier: 'configured' });
import { yamlMap as map, yamlList as list, yamlScalar as scalar } from '../text.ts';
// An image written as an expression is known only when the pipeline runs.
const fixed = (image: unknown): image is string => typeof image === 'string' && !!image.trim() && !image.includes('$');

// Setup actions name a runtime version. Which version a matrix picks is not known statically.
const setups: Record<string, {input: string; runtime?: string; manager?: string}> = {
  'actions/setup-node': { runtime: 'node', input: 'node-version' },
  'actions/setup-python': { runtime: 'python', input: 'python-version' },
  'actions/setup-go': { runtime: 'go', input: 'go-version' },
  'actions/setup-java': { runtime: 'java', input: 'java-version' },
  'actions/setup-dotnet': { runtime: 'dotnet', input: 'dotnet-version' },
  'ruby/setup-ruby': { runtime: 'ruby', input: 'ruby-version' },
  'oven-sh/setup-bun': { runtime: 'bun', input: 'bun-version' },
  'denoland/setup-deno': { runtime: 'deno', input: 'deno-version' },
  'pnpm/action-setup': { manager: 'pnpm', input: 'version' },
};

// A service container is the pipeline's own statement of which image the tests need.
function service(_node: YamlNode, image: YamlNode | undefined, file: Content, serviceOf: Lookup, ports?: YamlNode, env?: YamlNode) {
  const ref = scalar(image);
  const need = fixed(ref) ? serviceOf(ref) : undefined;
  if (!need || !image) return [];
  const facts = [declared(fact('service-need', { service: need.service, version: need.version, image: need.image }, file,
    image.location.line, `image: ${need.image}`))];
  for (const item of list(ports)) {
    const port = Number(/(\d+)(?:\/\w+)?$/.exec(String(scalar(item) ?? ''))?.[1]);
    if (port >= 1 && port <= 65535) facts.push(declared(fact('port', { workload: need.service, port }, file, item.location.line)));
  }
  for (const [key, entry] of map(env)) {
    facts.push(declared(fact('environment-key', { key, workload: need.service }, file, entry.keyLocation?.line)));
  }
  return facts;
}

function githubActions(file: Content, serviceOf: Lookup) {
  const facts: Contribution[] = [];
  for (const job of map(map(decodeYaml(file.text, file.path, { redactErrors: true })).get('jobs')).values()) {
    for (const node of map(map(job).get('services')).values()) {
      const spec = map(node);
      facts.push(...service(node, spec.get('image'), file, serviceOf, spec.get('ports'), spec.get('env')));
    }
    for (const step of list(map(job).get('steps'))) {
      const setup = setups[String(scalar(map(step).get('uses')) ?? '').split('@')[0]?.toLowerCase() ?? ''];
      const input = setup && map(map(step).get('with')).get(setup.input);
      const version = plainVersion(scalar(input));
      if (!setup || !input || !version) continue;
      const quote = `${setup.input}: ${version}`;
      facts.push(configured(setup.runtime
        ? fact('runtime-version', { runtime: setup.runtime, version }, file, input.location.line, quote)
        : fact('package-manager', { ecosystem: 'node', manager: setup.manager, version }, file, input.location.line, quote)));
    }
  }
  return facts;
}

const notJobs = ['default', 'variables', 'workflow', 'include', 'stages', 'cache', 'services', 'image'];

function gitlabCi(file: Content, serviceOf: Lookup) {
  const root = map(decodeYaml(file.text, file.path, { redactErrors: true }));
  const jobs = [...root].filter(([name]) => !notJobs.includes(name)).map(([, node]) => map(node));
  const facts: Contribution[] = [];
  for (const scope of [root, map(root.get('default')), ...jobs]) {
    for (const node of list(scope.get('services'))) {
      facts.push(...service(node, node.kind === 'mapping' ? node.entries.get('name') : node, file, serviceOf));
    }
    const raw = scope.get('image');
    const image = raw?.kind === 'mapping' ? raw.entries.get('name') : raw;
    const ref = scalar(image);
    const runtime = fixed(ref) ? runtimeOfImage(ref) : undefined;
    if (runtime?.version && image) {
      facts.push(configured(fact('runtime-version', runtime, file, image.location.line, `image: ${scalar(image)}`)));
    }
    for (const [key, entry] of map(scope.get('variables'))) {
      facts.push(declared(fact('environment-key', { key }, file, entry.keyLocation?.line)));
    }
  }
  return facts;
}

const detector = (type: string, files: string[], read: typeof githubActions): Detector => ({
  type, tiers: ['declared', 'configured'], files,
  detect: ({ files: given, serviceOf, warn }) => eachFile(given, warn, (file) => read(file, serviceOf)),
});

export const ciDetectors = [
  detector('github-actions-services', ['/.github/workflows/*.yml', '/.github/workflows/*.yaml'], githubActions),
  detector('gitlab-ci-services', ['/.gitlab-ci.yml'], gitlabCi),
];
