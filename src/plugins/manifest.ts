import type { PluginKind } from './protocol.ts';

export type Args = readonly [string, ...string[]];
export interface PluginManifest {
  readonly apiVersion: 'sbx.plugin/v1alpha1';
  readonly name: string;
  readonly kind: PluginKind;
  readonly version: string;
  readonly command: Args;
  readonly protocolVersion?: number;
  readonly reads?: readonly string[];
  readonly locations?: readonly string[];
  readonly capabilities?: readonly string[];
}
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Ajv } from 'ajv';
import schema from '../../schema/plugin-v1alpha1.json' with { type: 'json' };
import { decodeYaml, toData } from '../compose/yaml.js';
import { DiscoveryError } from '../errors.ts';
import { isWithin, readText } from '../files.js';
import { fail } from './errors.ts';

export const manifestName = 'sbx-plugin.yaml';
export const protocolVersion = 1;
const maxManifestBytes = 64 * 1024;
const validate = new Ajv({ allErrors: true, ownProperties: true, strict: true, strictRequired: false, strictTypes: false })
  .compile<PluginManifest>(schema);
// A reader is sent file text. It is never sent a secrets file or Git metadata.
const refused = /^(?:\.env(?:\..*)?|\.git)$/i;

export async function readManifest(directory: string): Promise<PluginManifest> {
  let data: unknown;
  try {
    const text = await readText(join(directory, manifestName), maxManifestBytes);
    data = toData(decodeYaml(text, manifestName, { redactErrors: true }));
  } catch (error) {
    if (!(error instanceof DiscoveryError) && !(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ELOOP'))) throw error;
    fail('PLUGIN_INVALID', `A plug-in needs a readable ${manifestName} file.`);
  }
  if (!validate(data)) fail('PLUGIN_INVALID', `The ${manifestName} file does not match the sbx.plugin/v1alpha1 schema.`);
  if ((data.protocolVersion ?? protocolVersion) !== protocolVersion) {
    fail('PLUGIN_VERSION', `The plug-in speaks protocol ${data.protocolVersion}. This sbx speaks protocol ${protocolVersion}.`);
  }
  if (data.reads?.some((path) => path.split('/').some((part) => refused.test(part)))) {
    fail('PLUGIN_INVALID', 'A reader cannot ask for an environment file or Git metadata.');
  }
  return data;
}

// The argv to start. No shell and no PATH lookup: the program is a file of the plug-in, or the
// Node.js that runs sbx followed by a script of the plug-in.
export function startCommand(directory: string, manifest: PluginManifest, files: readonly string[]): Args {
  const inside = (name: string) => {
    const path = resolve(directory, name);
    const local = relative(directory, path).split(sep).join('/');
    if (isAbsolute(name) || !isWithin(directory, path) || !files.includes(local)) {
      fail('PLUGIN_INVALID', `The command names "${name}", which is not a file in the plug-in directory.`);
    }
    return path;
  };
  const [program, ...rest] = manifest.command;
  if (program !== 'node') return [inside(program), ...rest];
  if (rest[0] === undefined) fail('PLUGIN_INVALID', 'The command needs a script after node.');
  return [process.execPath, inside(rest[0]), ...rest.slice(1)];
}
