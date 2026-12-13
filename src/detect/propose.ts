import type { SourceLocation } from '../errors.ts';
import type { Flags } from '../wiring/bindings.ts';
import type { Request, Report } from './contracts.ts';
import type { Reviewed, Proposal } from './proposal.ts';
interface Options extends Request {
  profile?: string | undefined; flags?: Flags; scan?: typeof scanMachine; agentSettings?: Request['machine'];
}
import { chmod, mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { decodeYaml, toData } from '../compose/yaml.ts';
import { DiscoveryError } from '../errors.ts';
import { confinedPath } from '../files.ts';
import { configFiles, frontendDirectory, overlayErrors } from '../plan/config.js';
import { loadRecipes, matchRecipe } from '../recipes/index.ts';
import { draftOverlay, draftVersion, proposalTable } from './draft.ts';
import { repository } from './hints.ts';
import { detect } from './index.ts';
import { scanMachine } from './machine.ts';
import { matchNeeds } from './match.ts';
import { runtimeImages, serviceCatalog } from './services.ts';

export const proposalVersion = 1;
export const draftFile = `${frontendDirectory}/sandbox.yaml`;

function fail(code: string, message: string, location?: SourceLocation): never { throw new DiscoveryError(code, message, location); };

// The image names the scan should look for on the engine: every service and workload image the
// facts name, and the runtime images of the fallback.
const repositories = (report: Reviewed) => [...new Set([
  ...report.facts.filter(({ kind }) => kind === 'service-need')
    .map(({ service, image }) => image ?? (service && serviceCatalog[service]?.image)).filter((image): image is string => !!image).map(repository),
  ...report.facts.filter(({ kind, image }) => kind === 'workload' && image).map(({ image }) => repository(image ?? '')),
  ...Object.values(runtimeImages),
])].sort();

// A fact that only an agent's word stands behind is never drafted. It is taken out before matching and
// listed as a decision, so the draft holds it as a comment a person must act on. A suggested fact an
// agent shares with a detector is held back too: the safe direction when the two cannot be told apart.
function withhold(report: Report): Reviewed {
  const held = report.facts
    .filter(({ tier, evidence }) => tier === 'suggested' && evidence.some(({ detector }) => detector === 'agent'));
  if (!held.length) return report;
  const decisions = held.map(({ kind, tier, review, conflicts, evidence, overridden, ...fields }) => {
    const first = evidence[0];
    if (!first) throw new TypeError('Missing suggestion evidence.');
    const { file, line } = first;
    const said = JSON.stringify(fields);
    return {
      code: 'DETECT_SUGGESTED', item: String(Object.values(fields)[0]), kind: 'suggestion', fact: kind, evidence,
      message: `An agent suggests ${kind} ${said.length > 240 ? `${said.slice(0, 240)}...` : said} (from ${file}:${line}). ` +
        'The draft does not use it. To accept it, write it in the overlay yourself.',
    };
  });
  return { ...report, facts: report.facts.filter((fact) => !held.includes(fact)), decisions: [...report.decisions, ...decisions] };
}

/**
 * Detection end to end: read facts, scan the machine, match them, and draft an overlay. Nothing is
 * written, run, pulled or installed, unless `suggest` asks the agent that machine settings bound.
 * `scan` is the machine scan, which a test replaces. `agentSettings` says where machine settings are.
 */
export async function proposeOverlay({
  tree, app, envTemplates, profile, flags, limits, scan = scanMachine, suggest = false, suggestFiles,
  harness, harnessOrFirstAvailable, agentSettings, agentLimits,
}: Options = {}): Promise<Proposal> {
  const report = withhold(await detect({
    tree, app, envTemplates, ...(limits && {limits}),
    ...(suggest === true && { suggest, suggestFiles, harness, harnessOrFirstAvailable, machine: agentSettings, ...(agentLimits && {agentLimits}) }),
  }));
  const { root } = report.tree;
  // A broken repo recipe is already a warning in the report. The built-in recipes still apply.
  const recipes = await loadRecipes(root).catch((error: unknown) => {
    if (!(error instanceof DiscoveryError)) throw error;
    return { match: matchRecipe };
  });
  const machine = await scan({ tree: root, profile, flags, repositories: repositories(report) });
  const match = matchNeeds(report, machine, recipes);
  const draft = draftOverlay(match);
  const overlay = toData(decodeYaml(draft, draftFile));
  if (overlayErrors(overlay)) fail('DETECT_INVALID', 'The drafted overlay does not match the sandbox/v1alpha2 schema.');
  return {
    version: proposalVersion, tree: report.tree, ...(report.app && { app: report.app }), apiVersion: draftVersion, file: draftFile,
    draft, overlay, proposal: proposalTable(match),
    matching: [...match.items, ...match.environment].map((rest) => ({
      ...('id' in rest ? { item: rest.id, kind: rest.kind, runner: rest.runner } : {item: rest.key, kind: 'environment'}),
      rule: rest.rule, why: rest.why, facts: rest.evidence,
      ...('machine' in rest && rest.machine.length && { machine: rest.machine }),
    })),
    decisions: match.decisions, unresolved: match.decisions, machine,
    warnings: report.warnings, limits: { hit: report.limits.hit }, ...(report.agent && { agent: report.agent }),
  };
}

/**
 * Writes the draft to `.sbx/sandbox.yaml`. It never replaces a file: any overlay the tree already
 * holds stops it. The file is created new, for its owner only, in a real folder of the tree.
 */
export async function writeDraft(root: string, text: string): Promise<string> {
  const location = { file: draftFile, line: 1, column: 1 };
  const existing: string[] = await configFiles(root);
  if (existing[0]) fail('CONFIG_EXISTS', 'The overlay already exists.', { ...location, file: existing[0] });
  const directory = join(root, dirname(draftFile));
  await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
  });
  // A link in place of the folder could send the file out of the tree.
  if (await confinedPath(root, directory, 'directory', location) !== directory) {
    fail('INVALID_FILE', 'The .sbx folder must be a real folder, not a link.', location);
  }
  let file;
  try {
    file = await open(join(root, draftFile), 'wx', 0o600);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
    fail('CONFIG_EXISTS', 'The overlay already exists.', location);
  }
  try {
    await file.writeFile(text);
    await chmod(join(root, draftFile), 0o600);
  } finally {
    await file.close();
  }
  return draftFile;
}

/** `init --detect [--write]`. */
export async function initDetected(options: Options, write?: boolean): Promise<Proposal> {
  const proposal = await proposeOverlay(options);
  return write ? { ...proposal, written: await writeDraft(proposal.tree.root, proposal.draft) } : proposal;
}
