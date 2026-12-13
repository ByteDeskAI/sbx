import { rows } from './result.ts';
import type { Action } from './dispatch.ts';
import { failures, flag, list, text } from './options.ts';

export const detectCommands: Action[] = [{
  type: 'detect',
  usage: ['detect [--tree <directory>] [--app <directory>] [--env-templates] [--suggest [--suggest-file <pattern>]...]'],
  options: { tree: text, app: text, 'env-templates': flag, suggest: flag, 'suggest-file': list },
  // A wider allow-list means nothing without the agent it is for.
  validate: (values) => values.suggest === true || values['suggest-file'] === undefined,
  async execute({ values, machine }) {
    const { detect } = await import('../detect/index.js');
    return detect({
      tree: values.tree, app: values.app, envTemplates: values['env-templates'], suggest: values.suggest,
      suggestFiles: values['suggest-file'], harness: values.harness,
      harnessOrFirstAvailable: values['harness-or-first-available'], machine,
    });
  },
  // A report that leaves a choice open, or that a limit cut short, is printed in full and exits 1.
  exitCode: (result) => (rows(result, 'decisions').length ||
    (result && 'limits' in result && rows(result.limits, 'hit').length) ? 1 : 0),
  failure: failures.discovery,
}];
