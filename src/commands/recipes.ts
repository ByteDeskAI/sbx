import type { Action } from './dispatch.ts';
import { failures, text } from './options.ts';

export const recipeCommands: Action[] = [{
  type: 'recipes',
  usage: ['recipes [--tree <directory>]'],
  options: { tree: text, 'plugin-store': text },
  async execute({ values }) {
    const { recipeReport } = await import('../recipes/report.js');
    return recipeReport(values);
  },
  failure: failures.plan,
}];
