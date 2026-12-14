import { reporting } from './result.ts';
import type { Action, Values } from './dispatch.ts';
import { failures, text } from './options.ts';

const scope = '[--tree <directory>] [--profile <name>] [--docker-socket <path>]';
const options = { tree: text, profile: text, 'docker-socket': text, 'plugin-store': text };

async function wiring(values: Values) {
  const { engineFlags } = await import('../wiring/index.ts');
  const layers = { tree: values.tree, profile: values.profile, flags: engineFlags(values), pluginStore: values['plugin-store'] };
  return { report: await import('../wiring/report.ts'), layers };
}

export const wiringCommands: Action[] = [
  reporting({
    type: 'providers',
    usage: [`providers ls ${scope}`, `providers test [<instance>] ${scope}`],
    options,
    positionals: { min: 1, max: 2 },
    actions: ['ls', 'test'],
    validate: (_values, [action, ...rest]) => action === 'test' || !rest.length,
    async execute({ values, positionals: [action, instance] }) {
      const { report, layers } = await wiring(values);
      return action === 'ls' ? report.listProviders(layers) : report.testProviders(layers, instance);
    },
    exitCode: result => 'results' in result && result.results.some(item => item.status === 'missing') ? 1 : 0,
    failure: failures.plan,
  }),
  {
    type: 'config',
    usage: [`config explain [<setting>] ${scope}`, 'config render [--tree <directory>] [--config <file>]'],
    options: { ...options, config: text },
    positionals: { min: 1, max: 2 },
    actions: ['explain', 'render'],
    validate: (values, [action, ...rest]) => (action === 'explain' ? values.config === undefined
      : !rest.length && values.profile === undefined && values['docker-socket'] === undefined),
    async execute({ values, positionals: [action, setting] }) {
      if (action === 'render') {
        const { renderReport } = await import('../frontends/report.ts');
        return renderReport(values);
      }
      const { report, layers } = await wiring(values);
      return report.explainSettings(layers, setting);
    },
    failure: failures.plan,
  },
];
