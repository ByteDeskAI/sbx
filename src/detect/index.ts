import type { Detector, Lookup } from './port.ts';
import type { Catalog } from '../providers/registry.ts';
import type { Request, Warning, AppDecision, Report } from './contracts.ts';
import type { Fact, Tier } from './facts.ts';

type Definition = Omit<Detector, 'tiers'> & { tier?: Tier; tiers?: readonly Tier[] };
interface Detectors extends Catalog<Detector> {
  register(detector: Definition): Readonly<Detector>;
  snapshot(): Catalog<Detector>;
}
import { relative, resolve, sep } from 'node:path';
import { DiscoveryError } from '../errors.ts';
import { confinedPath } from '../files.ts';
import { createRegistry } from '../providers/registry.ts';
import { loadRecipes, matchRecipe } from '../recipes/index.js';
import { readTree } from '../tree.ts';
import { composeDetector } from './detectors/compose.ts';
import { ciDetectors } from './detectors/ci-services.ts';
import { devContainersDetector } from './detectors/dev-containers.ts';
import { dockerfileDetector } from './detectors/dockerfile.ts';
import { envTemplatesDetector } from './detectors/env-templates.ts';
import { frameworkDetector } from './detectors/framework-settings.ts';
import { kubernetesDetector } from './detectors/kubernetes.ts';
import { lockfileDetector } from './detectors/lockfile-hints.ts';
import { migrationsDetector } from './detectors/migrations.ts';
import { monorepoDetector } from './detectors/monorepo-tools.ts';
import { manifestDetector } from './detectors/package-manifests.ts';
import { procfileDetector } from './detectors/procfile.ts';
import { runtimeVersionsDetector } from './detectors/runtime-versions.ts';
import { taskRunnersDetector } from './detectors/task-runners.ts';
import { isFact, isReport, tiers } from './facts.ts';
import { imageParts, tagVersion } from './hints.ts';
import { matcher } from './ignore.ts';
import { evidence, mergeFacts } from './merge.ts';
import { defaultLimits, scanTree } from './scan.ts';
import { dirname } from './text.ts';

export { mergeFacts } from './merge.ts';
export { defaultLimits } from './scan.ts';

export const detectVersion = 1;

// A detector is `{ type, tiers, files, detect({ files, present, app, serviceOf, warn }) }`. `files` lists
// the patterns it wants, in gitignore syntax. The core does every read and hands the detector only the
// text of matching files, so a detector never touches the filesystem, a process or the network.
// `scope: 'app'` marks files that belong to one app of a monorepo. `prefix: true` asks for the start
// of a large file instead of skipping it. `present` lists patterns whose paths are enough: those files
// are named to the detector and never opened. `templates: true` marks the one detector that may be
// given an env template, and then only its key names.
function patterns(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((pattern: unknown) => typeof pattern === 'string' && !!pattern);
}

export function createDetectorRegistry(): Detectors {
  const registry = createRegistry<Detector>('detector', ['detect']);
  return {
    ...registry,
    snapshot: () => registry.snapshot(),
    register(detector: Definition) {
      const listed = detector?.tiers ?? (detector?.tier ? [detector.tier] : []);
      if (!listed.length || !listed.every((tier) => tiers.includes(tier)) || !patterns(detector.files) ||
          !detector.files.length || (detector.present !== undefined && !patterns(detector.present))) {
        throw new DiscoveryError('PROVIDER_INVALID', 'A detector needs one or more known tiers and the file patterns it reads.');
      }
      return registry.register({ ...detector, tiers: Object.freeze([...listed]), files: Object.freeze([...detector.files]),
        ...(detector.present && {present: Object.freeze([...detector.present])}) });
    },
  };
}

export const detectors = createDetectorRegistry();
const builtin = [
  composeDetector, devContainersDetector, ...ciDetectors, manifestDetector, lockfileDetector, procfileDetector, dockerfileDetector,
  kubernetesDetector, runtimeVersionsDetector, monorepoDetector, frameworkDetector, migrationsDetector, envTemplatesDetector,
  taskRunnersDetector,
];
for (const detector of builtin) detectors.register(detector);

async function services(root: string, warn: (issue: Warning) => void): Promise<Lookup> {
  let match = matchRecipe;
  try {
    ({ match } = await loadRecipes(root));
  } catch (error) {
    if (!(error instanceof DiscoveryError)) throw error;
    warn({ code: String(error.code), message: error.message, file: error.location?.file, line: error.location?.line });
  }
  // Names a service after its recipe, or after the image itself when no recipe knows it.
  return (image) => {
    const { name, tag } = imageParts(image);
    const recipe: unknown = match(image);
    const service = recipe && typeof recipe === 'object' && 'image' in recipe && typeof recipe.image === 'string'
      ? recipe.image : name;
    return service && name ? { service, version: tagVersion(tag), image, recipe: Boolean(recipe) } : undefined;
  };
}

async function appPath(root: string, app?: string) {
  if (app === undefined) return undefined;
  const path = await confinedPath(root, resolve(root, app), 'directory', { file: app, line: 1, column: 1 });
  return relative(root, path).split(sep).join('/') || '.';
}

// Several folders that each hold a runnable app are a choice for a person, like any other
// disagreement inside one tier.
function appDecision(facts: Fact[]): AppDecision[] {
  const folders = new Map<string, Fact[]>();
  for (const item of facts.filter(({ kind, path }) => kind === 'workload' && path)) {
    if (!item.path) continue;
    const folder = folders.get(item.path) ?? [];
    folder.push(item);
    folders.set(item.path, folder);
  }
  if (folders.size < 2) return [];
  return [{
    code: 'DETECT_CONFLICT', kind: 'app',
    message: 'Several folders hold an app. Choose one with --app <directory>.',
    candidates: [...folders.keys()].sort().map((path) => ({
      path, workloads: [...new Set((folders.get(path) ?? []).map(({ workload }) => workload).filter(name => name !== undefined))].sort(),
      evidence: evidence(folders.get(path) ?? []),
    })),
  }];
}

/**
 * Reads facts from the files in a tree and merges them by tier. Nothing is written or run, unless
 * `suggest` asks the agent that machine settings bound.
 * A report with open decisions or reached limits is still a complete, valid report.
 */
export async function detect({
  tree = process.cwd(), app, envTemplates = false, limits: overrides, suggest = false, suggestFiles = [],
  harness, harnessOrFirstAvailable, machine, agentLimits,
}: Request = {}, providers: Catalog<Detector> & { snapshot?(): Catalog<Detector> } = detectors): Promise<Report> {
  const registry = providers.snapshot?.() ?? providers;
  const workspace = await readTree(tree);
  const selected = await appPath(workspace.root, app);
  const limits = { ...defaultLimits, ...overrides };
  const scan = await scanTree(workspace.root, limits, { envTemplates: envTemplates === true });
  const warnings: Warning[] = [];
  const facts: Fact[] = [];
  const serviceOf = await services(workspace.root, ({ code, message, file, line }) =>
    warnings.push({ code, message, ...(file ? { file, line: line ?? 1 } : {}) }));

  const others = new Set<string>();
  for (const type of registry.types()) {
    const detector = registry.get(type);
    const warn = ({ code, message, file, line }: Warning) =>
      warnings.push({ code, message, detector: type, ...(file ? { file, line: line ?? 1 } : {}) });
    const wants = matcher(detector.files);
    const names = matcher(detector.present ?? []);
    const files = [];
    const present = [];
    let matched = 0;
    for (const path of scan.files) {
      const read = wants(path);
      if ((!read && !names(path)) || (scan.isTemplate(path) && detector.templates !== true)) continue;
      // With one app selected, the other apps' own files say nothing about this run.
      const other = detector.scope === 'app' && selected && !['.', selected].includes(dirname(path));
      if (!read) {
        if (!other) present.push(path);
      } else if (other) {
        // Counted once, however many detectors wanted the file.
        if (!others.has(path)) scan.skip('other-app');
        others.add(path);
      }
      else if ((matched += 1) > limits.maxDetectorFiles) {
        // One kind of file can fill a repo, such as thousands of manifests. Each detector gets a share.
        scan.skip('detector-limit');
        scan.reach('maxDetectorFiles', `A detector matched more than ${limits.maxDetectorFiles} files. The rest were not read.`);
        if (matched === limits.maxDetectorFiles + 1) {
          warn({ code: 'DETECT_LIMIT', message: 'More files matched than one detector is given.' });
        }
      } else files.push(await scan.read(path, detector.prefix));
    }
    const handed = files.filter(file => file !== null);
    if (!handed.length && !present.length) continue;
    const known = new Set([...handed.map(({ path }) => path), ...present]);
    let found;
    try {
      found = await detector.detect({ files: handed.map(file => ({ ...file })), present, app: selected, serviceOf, warn });
    } catch {
      // A detector's failure costs its own facts only. Its message may quote a file, so it is not shown.
      warn({ code: 'DETECTOR_FAILED', message: 'The detector failed and gave no facts.' });
      continue;
    }
    const only = detector.tiers.length === 1 ? detector.tiers[0] : undefined;
    const complete = (Array.isArray(found) ? found : [null]).map((item) => ({ ...item, tier: item?.tier ?? only, detector: type }));
    // A fact must match the schema, use a tier its detector declared and cite a file it was given.
    const valid = complete.filter((item): item is Fact => isFact(item) && detector.tiers.includes(item.tier) && known.has(item.source.file));
    if (valid.length !== complete.length) {
      warn({ code: 'DETECTOR_RESPONSE', message: `${complete.length - valid.length} facts were malformed and left out.` });
    }
    facts.push(...valid);
  }

  // The one place an agent is asked, and only with `--suggest`. Its facts join at the lowest tier, after
  // every detector, so the fact limit drops them first.
  let agent;
  if (suggest === true) {
    const { suggestFacts } = await import('../agent/suggest.js');
    const suggested = await suggestFacts({
      root: workspace.root, scan, allow: suggestFiles, harness, harnessOrFirstAvailable, machine, limits: agentLimits,
    });
    facts.push(...suggested.facts);
    warnings.push(...suggested.warnings);
    ({ agent } = suggested);
  }

  if (facts.length > limits.maxFacts) {
    scan.reach('maxFacts', `More than ${limits.maxFacts} facts were found. The rest were left out.`);
    facts.length = limits.maxFacts;
  }
  const merged = mergeFacts(facts);
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const report: Report = {
    version: detectVersion, tree: workspace, ...(selected ? { app: selected } : {}),
    facts: merged.facts,
    decisions: [...(selected ? [] : appDecision(facts)), ...merged.decisions],
    warnings: warnings.sort((a, b) => order(a.file ?? '', b.file ?? '') || (a.line ?? 0) - (b.line ?? 0) || order(a.code, b.code)),
    skipped: Object.fromEntries(Object.entries(scan.skipped).sort(([a], [b]) => order(a, b))),
    limits: { ...limits, hit: scan.hit },
    ...(agent && { agent }),
  };
  if (!isReport(report)) {
    throw new DiscoveryError('DETECT_INVALID', 'The detection report does not match the facts/v1alpha1 schema.');
  }
  return report;
}
