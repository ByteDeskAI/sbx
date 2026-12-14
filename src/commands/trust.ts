import type { Action } from './dispatch.ts';
import { failures, list, text } from './options.ts';

const scope = '[--grant-store <directory>] [--tree <directory>]';
const plan = `${scope} [--compose <file>]\n      [--config <file>] [--profile <name>] [--input <name=value>]...`;

export const trustCommands: Action[] = [{
  type: 'trust',
  usage: [
    `trust <review|enroll> ${plan} [--linked-root <directory>]... [--exec-dir <directory>]...`,
    `trust check ${plan}`,
    `trust revoke ${scope}`,
  ],
  options: {
    'grant-store': text, 'plugin-store': text, tree: text, compose: text, config: text, profile: text, input: list,
    'linked-root': list, 'exec-dir': list,
  },
  positionals: { min: 1 },
  actions: ['review', 'enroll', 'check', 'revoke'],
  // Only a review names linked roots and executable directories. A revocation selects a checkout
  // family by tree alone.
  validate: (values, [action]) =>
    (['review', 'enroll'].includes(action ?? '') || !(values['linked-root'] || values['exec-dir'])) &&
    !(action === 'revoke' && (values.compose || values.config || values.profile || values.input || values['plugin-store'])),
  async execute({ values, positionals: [action], launcher }) {
    const { trustCommand } = await import('../trust/cli.ts');
    if (action !== 'review' && action !== 'check' && action !== 'enroll' && action !== 'revoke') {
      throw new TypeError('Expected a trust action.');
    }
    return trustCommand(action, values, launcher);
  },
  failure: failures.trust,
}];
