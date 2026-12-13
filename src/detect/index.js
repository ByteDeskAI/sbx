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
export function createDetectorRegistry() {
  const registry = createRegistry('detector', ['detect']);
  return {
    ...registry,
    register(detector) {
      const listed = detector?.tiers ?? (detector?.tier ? [detector.tier] : []);
      if (!listed.length || !listed.every((tier) => tiers.includes(tier)) || !Array.isArray(detector.files) ||
          !detector.files.length || !detector.files.every((pattern) => typeof pattern === 'string' && pattern)) {
        throw new DiscoveryError('PROVIDER_INVALID', 'A detector needs one or more known tiers and the file patterns it reads.');
      }
      return registry.register({ ...detector, tiers: listed });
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

async function services(root, warn) {
  let match = matchRecipe;
  try {
    ({ match } = await loadRecipes(root));
  } catch (error) {
    if (!(error instanceof DiscoveryError)) throw error;
    warn({ code: error.code, message: error.message, file: error.location?.file, line: error.location?.line });
  }
  // Names a service after its recipe, or after the image itself when no recipe knows it.
  return (image) => {
    const { name, tag } = imageParts(image);
    const recipe = match(image);
    return name ? { service: recipe?.image ?? name, version: tagVersion(tag), image, recipe: Boolean(recipe) } : undefined;
  };
}

async function appPath(root, app) {
  if (app === undefined) return undefined;
  const path = await confinedPath(root, resolve(root, app), 'directory', { file: app, line: 1, column: 1 });
  return relative(root, path).split(sep).join('/') || '.';
}

// Several folders that each hold a runnable app are a choice for a person, like any other
// disagreement inside one tier.
function appDecision(facts) {
  const folders = new Map();
  for (const item of facts.filter(({ kind, path }) => kind === 'workload' && path)) {
    if (!folders.has(item.path)) folders.set(item.path, []);
    folders.get(item.path).push(item);
  }
  if (folders.size < 2) return [];
  return [{
    code: 'DETECT_CONFLICT', kind: 'app',
    message: 'Several folders hold an app. Choose one with --app <directory>.',
    candidates: [...folders.keys()].sort().map((path) => ({
      path, workloads: [...new Set(folders.get(path).map(({ workload }) => workload))].sort(),
      evidence: evidence(folders.get(path)),
    })),
  }];
}

/**
 * Reads facts from the files in a tree and merges them by tier. Nothing is written or run, unless
 * `suggest` asks the agent that machine settings bound.
 * A report with open decisions or reached limits is still a complete, valid report.
 */
/** @param {{tree?:string|undefined, app?:string|undefined, envTemplates?:boolean|undefined, suggest?:boolean|undefined, suggestFiles?:string[]|undefined, harness?:string|undefined, harnessOrFirstAvailable?:string[]|undefined, machine?:import("../wiring/contracts.ts").Machine|undefined, limits?:object, agentLimits?:object}} [options] */
export async function detect({
  tree = process.cwd(), app, envTemplates = false, limits: overrides, suggest = false, suggestFiles = [],
  harness, harnessOrFirstAvailable, machine, agentLimits,
} = {}, registry = detectors) {
  const workspace = await readTree(tree);
  const selected = await appPath(workspace.root, app);
  const limits = { ...defaultLimits, ...overrides };
  const scan = await scanTree(workspace.root, limits, { envTemplates: envTemplates === true });
  const warnings = [];
  const facts = [];
  const serviceOf = await services(workspace.root, ({ code, message, file, line }) =>
    warnings.push({ code, message, ...(file ? { file, line: line ?? 1 } : {}) }));

  const others = new Set();
  for (const type of registry.types()) {
    const detector = registry.get(type);
    const warn = ({ code, message, file, line }) =>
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
    const handed = files.filter(Boolean);
    if (!handed.length && !present.length) continue;
    let found;
    try {
      found = await detector.detect({ files: handed, present, app: selected, serviceOf, warn });
    } catch (error) {
      // A detector's failure costs its own facts only. Its message may quote a file, so it is not shown.
      warn({ code: 'DETECTOR_FAILED', message: 'The detector failed and gave no facts.' });
      continue;
    }
    const known = new Set([...handed.map(({ path }) => path), ...present]);
    const only = detector.tiers.length === 1 ? detector.tiers[0] : undefined;
    const complete = (Array.isArray(found) ? found : [null]).map((item) => ({ ...item, tier: item?.tier ?? only, detector: type }));
    // A fact must match the schema, use a tier its detector declared and cite a file it was given.
    const valid = complete.filter((item) => isFact(item) && detector.tiers.includes(item.tier) && known.has(item.source.file));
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
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const report = {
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
