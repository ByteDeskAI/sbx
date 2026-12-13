import { parseArgs } from 'node:util';
import packageManifest from '../../package.json' with { type: 'json' };
import { enhanceCommandOutput } from '../agent/enhance.js';
import { commandName } from '../branding.js';
import { DiscoveryError } from '../errors.js';
import { inventoryVersion } from '../inventory.js';
import { RunError } from '../run/errors.js';
import { scopedTree } from '../run/store.js';
import { failures, flag, list, text } from './options.js';
import { resolveCommandOutputSchema } from './schemas.js';

export const usageText = (registry) => `Usage:
${registry.list().flatMap(({ usage }) => usage).map((line) => `  ${commandName} ${line}`).join('\n')}

Grant store defaults to ~/.${commandName}-grants. Run store defaults to ~/.${commandName}-runs.
Plug-in store defaults to ~/.config/${commandName}/plugins. Commands that compile a plan or resolve providers also take --plugin-store.
Use ${commandName} ls to find the run ID when several runs match a tree.
Pass --acp [--harness <name> | --harness-or-first-available <list>] --prompt <text> to enhance a command result with AI.
Command results use versioned JSON. Errors and progress go to stderr.`;

// Shared flags parsed across the dispatcher.
const shared = {
  json: flag,
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  acp: flag,
  harness: text,
  'harness-or-first-available': list,
  prompt: text,
};
const sharedNames = new Set(['json', 'acp', 'harness', 'harness-or-first-available', 'prompt']);
const acpDisallowedTypes = new Set(['up', 'trust', 'logins']);

function validAcpFlags(command, values, positionals) {
  const hasAcp = values.acp === true;
  const hasPrompt = values.prompt !== undefined;
  const hasHarness = values.harness !== undefined;
  const hasFallbackList = values['harness-or-first-available'] !== undefined;

  if (hasHarness && hasFallbackList) return false;
  if (hasFallbackList && values['harness-or-first-available'].some((item) => item.split(',').some((part) => !part.trim()))) {
    return false;
  }

  if (hasAcp) {
    if (!hasPrompt || !values.prompt.trim()) return false;
    if (!command) return true; // `--help --acp --prompt ...`
    if (acpDisallowedTypes.has(command.type)) return false;
    if (command.type === 'volume' && positionals[0] === 'rm') return false;
    if (command.type === 'status' && values.watch) return false;
    if (command.type === 'spi' && positionals[0] === 'context-provider') return false;
    return true;
  }

  if (hasPrompt) return false;
  if (hasHarness || hasFallbackList) {
    return Boolean(command && Object.hasOwn(command.options, 'suggest') && values.suggest === true);
  }
  return true;
}

function cleanCommandValues(command, values) {
  const copy = { ...values };
  delete copy.acp;
  delete copy.prompt;
  if (!command || !Object.hasOwn(command.options, 'suggest') || !values.suggest || values.acp) {
    delete copy.harness;
    delete copy['harness-or-first-available'];
  }
  return copy;
}

function accepts(command, values, positionals) {
  if (!validAcpFlags(command, values, positionals)) return false;
  const { min = 0, max = min } = command.positionals ?? {};
  const commandValues = cleanCommandValues(command, values);
  return positionals.length >= min && positionals.length <= max &&
    (!command.actions || command.actions.includes(positionals[0])) &&
    Object.keys(values).every((name) => sharedNames.has(name) || Object.hasOwn(command.options, name)) &&
    !Object.values(values).flat().includes('') && (command.validate?.(commandValues, positionals) ?? true);
}

// Runs one command line against the registry and returns the process exit code. A command's
// positionals are the words after its name. A command that streams writes its own lines with `out`.
export async function dispatch(registry, argv, { launcher, machine, out = console.log, err = console.error } = {}) {
  const usage = usageText(registry);
  let command;
  try {
    const options = Object.assign({}, ...registry.list().map((entry) => entry.options), shared);
    const { values, positionals: [name, ...positionals] } = parseArgs({ args: argv, options, allowPositionals: true });
    if (values.help || (!argv.length && !values.version)) {
      if (values.version || !validAcpFlags(null, values, [])) throw new DiscoveryError('INVALID_ARGUMENT', usage);
      const helpValue = values.json ? { version: inventoryVersion, usage } : usage;
      if (values.acp) {
        const schemaDescriptor = resolveCommandOutputSchema('help', [], values);
        const enhanced = await enhanceCommandOutput({
          commandName: 'help',
          positionals: [],
          options: values,
          result: helpValue,
          schemaDescriptor,
          prompt: values.prompt,
          machine,
          harness: values.harness,
          harnessOrFirstAvailable: values['harness-or-first-available'],
        });
        out(values.json ? JSON.stringify(enhanced.value) : enhanced.value);
        return 0;
      }
      out(values.json ? JSON.stringify(helpValue) : helpValue);
      return 0;
    }
    if (values.version) {
      const extraFlags = Object.keys(values).some((key) => key !== 'version' && key !== 'json');
      if (name !== undefined || positionals.length > 0 || extraFlags) {
        throw new DiscoveryError('INVALID_ARGUMENT', usage);
      }
      const packageVersion = packageManifest.version;
      out(values.json
        ? JSON.stringify({ version: inventoryVersion, packageVersion })
        : `${commandName} ${packageVersion}`);
      return 0;
    }
    if (registry.has(name)) command = registry.get(name);
    if (!command || !accepts(command, values, positionals)) throw new DiscoveryError('INVALID_ARGUMENT', usage);
    const print = (result) => out(JSON.stringify(result, null, 2));
    const commandValues = cleanCommandValues(command, values);
    const result = await command.execute({ values: commandValues, positionals, launcher, machine, print, out });
    const exitCode = command.exitCode?.(result) ?? 0;
    if (result !== undefined) {
      if (values.acp) {
        const root = commandValues.tree ? await scopedTree(commandValues.tree).catch(() => undefined) : undefined;
        const schemaDescriptor = resolveCommandOutputSchema(command.type, positionals, commandValues);
        const enhanced = await enhanceCommandOutput({
          commandName: command.type,
          positionals,
          options: commandValues,
          result,
          schemaDescriptor,
          prompt: values.prompt,
          root,
          machine,
          harness: values.harness,
          harnessOrFirstAvailable: values['harness-or-first-available'],
        });
        print(enhanced.value);
      } else {
        print(result);
      }
    }
    return exitCode;
  } catch (error) {
    const argumentError = error.code?.startsWith('ERR_PARSE_ARGS_');
    const invalidInput = error instanceof DiscoveryError || argumentError;
    const problem = invalidInput || error instanceof RunError
      ? {
        code: argumentError ? 'INVALID_ARGUMENT' : error.code,
        message: argumentError ? usage : error.message, location: error.location, issues: error.issues,
        runId: error.runId, step: error.step, log: error.log, exitCode: error.exitCode, seeds: error.seeds,
        ...(error.attempts && { attempts: error.attempts }),
      }
      : { ...(command?.failure ?? failures.plan) };
    err(JSON.stringify({ version: inventoryVersion, error: problem }));
    return invalidInput ? 2 : 1;
  }
}
