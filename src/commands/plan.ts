import type { CapabilityPlan } from '../wiring/bindings.ts';
import { hasStatus, reportValue, rows } from './result.ts';
import type { Action, Values } from './dispatch.ts';
import { readInventory } from '../inventory.ts';
import { failures, flag, list, text } from './options.ts';

const source = { tree: text, compose: text };
const plan = { ...source, config: text, profile: text, input: list, 'plugin-store': text };

interface Plan extends CapabilityPlan { readonly profile: { readonly name: string | null } }
function validPlan(value: unknown): value is Plan {
  return !!value && typeof value === 'object' && 'profile' in value && !!value.profile &&
    typeof value.profile === 'object' && 'name' in value.profile &&
    (value.profile.name === null || typeof value.profile.name === 'string');
}
async function report(values: Values, explain?: boolean, check?: typeof checkProviders) {
  const { compilePlan } = await import('../plan/compiler.js');
  const { planReport } = await import('../plan/report.js');
  const plan: unknown = await compilePlan(values);
  if (!validPlan(plan)) throw new TypeError('Expected a compiled profile.');
  await check?.(plan, values);
  return reportValue(planReport(plan, explain));
}

// `validate` also resolves the providers, so a plan the chosen engine cannot run fails before `up`.
// A process confined to the tree by Node's permission model cannot see machine settings. It
// validates the plan alone, since guessing the bindings without that file would mislead.
async function checkProviders(plan: Plan, { tree, profile, 'plugin-store': pluginStore }: Values) {
  const { checkCapabilities, resolveProviders } = await import('../wiring/index.ts');
  const bound = await resolveProviders({ tree, profile: plan.profile.name ?? profile, pluginStore }).catch((error: unknown) => {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ERR_ACCESS_DENIED') throw error;
  });
  if (bound) checkCapabilities(plan, bound);
}

export const planCommands: Action[] = [
  {
    type: 'inventory',
    usage: ['inventory [--tree <directory>] [--compose <file>]'],
    options: source,
    execute: ({ values }) => readInventory({ tree: values.tree, compose: values.compose }),
    failure: failures.discovery,
  },
  {
    type: 'doctor',
    usage: ['doctor [--tree <directory>] [--compose <file>] [--config <file>] [--profile <name>]\n' +
      '      [--input <name=value>]... [--docker-socket <path>]'],
    options: { ...plan, 'docker-socket': text },
    async execute({ values }) {
      const { doctor } = await import('../run/doctor.js');
      return doctor(values);
    },
    exitCode: (result) => (rows(result, 'prerequisites').some(item => hasStatus(item, 'missing')) ? 1 : 0),
    failure: failures.plan,
  },
  {
    type: 'validate',
    usage: ['validate [--tree <directory>] [--compose <file>] [--config <file>] [--profile <name>]\n' +
      '      [--input <name=value>]...'],
    options: plan,
    execute: ({ values }) => report(values, true, checkProviders),
    failure: failures.plan,
  },
  {
    type: 'plan',
    usage: ['plan [--explain] [--tree <directory>] [--compose <file>] [--config <file>] [--profile <name>]\n' +
      '      [--input <name=value>]...'],
    options: { ...plan, explain: flag },
    execute: ({ values }) => report(values, values.explain),
    failure: failures.plan,
  },
  {
    type: 'init',
    usage: [
      'init [--write] [--tree <directory>] [--compose <file>] [--config <file>] [--profile <name>]',
      'init --detect [--write] [--tree <directory>] [--app <directory>] [--env-templates] [--profile <name>]\n' +
        '      [--docker-socket <path>] [--suggest [--suggest-file <pattern>]...]',
    ],
    options: {
      ...plan, write: flag, detect: flag, app: text, 'env-templates': flag, 'docker-socket': text, suggest: flag, 'suggest-file': list,
    },
    // The detection flags belong to --detect, which drafts from the repo's files and reads no overlay.
    // A wider allow-list means nothing without the agent it is for.
    validate: (values) => (values.detect ? ['config', 'compose', 'plugin-store']
      : ['app', 'env-templates', 'docker-socket', 'suggest', 'suggest-file']).every((name) => values[name] === undefined) &&
      (values.suggest === true || values['suggest-file'] === undefined),
    async execute({ values, machine }) {
      if (values.detect) {
        const { initDetected } = await import('../detect/propose.ts');
        const { engineFlags } = await import('../wiring/index.ts');
        const { tree, app, profile, 'env-templates': envTemplates } = values;
        const { suggest, 'suggest-file': suggestFiles, harness, 'harness-or-first-available': harnessOrFirstAvailable } = values;
        return reportValue(await initDetected({
          tree, app, envTemplates, profile, flags: engineFlags(values),
          suggest, suggestFiles, harness, harnessOrFirstAvailable, agentSettings: machine,
        }, values.write));
      }
      const { initOverlay } = await import('../plan/compiler.js');
      return initOverlay(values, values.write);
    },
    failure: failures.plan,
  },
];
