import { hasStatus, reportValue, rows, type CommandResult } from './result.ts';
import type { Action, CommandInput } from './dispatch.ts';
import { failures, flag, list, text } from './options.ts';

const scope = '[--run-store <directory>] [--tree <directory>]';
const store = { 'run-store': text, tree: text };
const engine = { 'docker-socket': text };
const runId = { min: 0, max: 1 };

const failed = (result: CommandResult): number => (rows(result, 'issues').length ||
  rows(result, 'results').some(item => rows(item, 'issues').length) ||
  rows(result, 'checks').some(item => hasStatus(item, 'failed')) ? 1 : 0);

async function execute(type: string, { values, positionals: [id], launcher, print, out }: CommandInput) {
  const { runCommand } = await import('../run/cli.js');
  const result: unknown = await runCommand(type, values.seed === undefined ? values : { ...values, seed: Number(values.seed) }, id, launcher, print, out);
  return result === undefined ? undefined : reportValue(result);
}

type RunAction = Omit<Action, 'execute'>;
const run = (command: RunAction): Action => ({
  execute: (context) => execute(command.type, context),
  exitCode: failed,
  failure: failures.run,
  ...command,
});

const actions: RunAction[] = [
  {
    type: 'up',
    usage: ['up [--grant-store <directory>] [--run-store <directory>] [--tree <directory>] [--compose <file>]\n' +
      '      [--config <file>] [--profile <name>] [--input <name=value>]... [--docker-socket <path>] [--seed <number>]'],
    options: {
      'grant-store': text, 'plugin-store': text, ...store, compose: text, config: text, profile: text, input: list, ...engine, seed: text,
    },
    validate: ({ seed }) => seed === undefined || (/^-?\d+$/.test(seed) && Number.isSafeInteger(Number(seed))),

  },
  {
    type: 'ls',
    usage: ['ls [--run-store <directory>] [--tree <directory> | --all]'],
    options: { ...store, all: flag },
    validate: (values) => !(values.all && values.tree),
  },
  { type: 'status', usage: [`status [<run-id>] ${scope} [--watch]`], options: { ...store, watch: flag }, positionals: runId },
  { type: 'check', usage: [`check [<run-id>] ${scope}`], options: store, positionals: runId },
  { type: 'logins', usage: [`logins [<run-id>] ${scope}`], options: store, positionals: runId },
  { type: 'logs', usage: [`logs <run-id> ${scope}`], options: store, positionals: { min: 1 } },
  {
    type: 'down',
    usage: [`down [<run-id>] ${scope} [--docker-socket <path>]`],
    options: { ...store, ...engine, 'plugin-store': text },
    positionals: runId,
  },
  {
    type: 'gc',
    usage: [`gc ${scope} [--docker-socket <path>] [--apply]`],
    options: { ...store, ...engine, apply: flag, 'plugin-store': text },
  },
];
export const runCommands: Action[] = actions.map(run);

runCommands.push({
  type: 'volume',
  usage: [
    'volume ls [--run-store <directory>] [--tree <directory>] [--profile <name>]',
    'volume inspect <source> [--run-store <directory>] [--tree <directory>] [--profile <name>] [--docker-socket <path>]',
    'volume rm <source> --confirm <id> [--run-store <directory>] [--tree <directory>] [--profile <name>] [--docker-socket <path>]',
  ],
  options: { ...store, ...engine, profile: text, confirm: text },
  actions: ['ls', 'inspect', 'rm'],
  positionals: { min: 1, max: 2 },
  validate: (values, [action, source]) => (action === 'ls' ? !source && values['docker-socket'] === undefined : Boolean(source)) &&
    (action === 'rm' ? Boolean(values.confirm) : values.confirm === undefined),
  /** @param {import('../run/volumes.ts').VolumeCommand} command @returns {Promise<import('../run/volumes.ts').VolumeReport>} */
  async execute(command) {
    const [action, source] = command.positionals;
    if (action !== 'ls' && action !== 'inspect' && action !== 'rm') throw new TypeError('Expected a volume action.');
    return (await import('../run/volumes.ts')).manageVolumes({
      values: command.values, positionals: source === undefined ? [action] : [action, source],
    });
  },
  failure: failures.run,
});
