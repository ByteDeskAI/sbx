import { failures, flag, list, text } from './options.js';

const scope = '[--run-store <directory>] [--tree <directory>]';
const store = { 'run-store': text, tree: text };
const engine = { 'docker-socket': text };
const runId = { min: 0, max: 1 };

const failed = (result) => (result?.issues?.length || result?.results?.some(({ issues }) => issues.length) ||
  result?.checks?.some(({ status }) => status === 'failed') ? 1 : 0);

async function execute(type, { values, positionals: [id], launcher, print, out }) {
  const { runCommand } = await import('../run/cli.js');
  return runCommand(type, values, id, launcher, print, out);
}

const run = (command) => ({
  execute: (context) => execute(command.type, context),
  exitCode: failed,
  failure: failures.run,
  ...command,
});

export const runCommands = [
  {
    type: 'up',
    usage: ['up [--grant-store <directory>] [--run-store <directory>] [--tree <directory>] [--compose <file>]\n' +
      '      [--config <file>] [--profile <name>] [--input <name=value>]... [--docker-socket <path>] [--seed <number>]'],
    options: {
      'grant-store': text, 'plugin-store': text, ...store, compose: text, config: text, profile: text, input: list, ...engine, seed: text,
    },
    validate: ({ seed }) => seed === undefined || (/^-?\d+$/.test(seed) && Number.isSafeInteger(Number(seed))),
    execute(context) {
      const { values } = context;
      if (values.seed !== undefined) values.seed = Number(values.seed);
      return execute('up', context);
    },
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
].map(run);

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
  /** @param {import('../run/volumes.js').VolumeCommand} command @returns {Promise<import('../run/volumes.js').VolumeReport>} */
  async execute(command) {
    return (await import('../run/volumes.js')).manageVolumes(command);
  },
  failure: failures.run,
});
