import type { Action } from './dispatch.ts';
import { failures, text } from './options.ts';

export const spiCommands: Action[] = [{
  type: 'spi',
  usage: [
    'spi status [--tree <directory>]',
    'spi context-provider [--run-store <directory>]',
  ],
  options: { tree: text, 'run-store': text },
  positionals: { min: 1, max: 1 },
  actions: ['status', 'context-provider'],
  validate: (values, [action]) => (action === 'status' ? values['run-store'] === undefined : values.tree === undefined),
  async execute({ values, positionals: [action], machine, out }) {
    if (action === 'status') {
      const { spiStatusReport } = await import('../spi/contracts.js');
      return spiStatusReport({ tree: values.tree, machine });
    }
    const { readContextRequest } = await import('../spi/context-input.ts');
    const reply = await readContextRequest(process.stdin, values['run-store'] ? { store: values['run-store'] } : {});
    out(JSON.stringify(reply));
    return undefined;
  },
  failure: failures.plan,
}];
