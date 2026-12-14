import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';

export interface Environment { HOME: string; TMPDIR: string; PATH: string }
export type Npm = (args: readonly string[], cwd: string) => SpawnSyncReturns<string>;
export function localEnv(base: string): Environment {
  return {
    HOME: base,
    TMPDIR: base,
    PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
  };
}

export async function localNpm(base: string, prefix: string): Promise<Npm> {
  await mkdir(base, { mode: 0o700 });
  await mkdir(prefix, { mode: 0o700, recursive: true });
  const env = {
    ...localEnv(base),
    npm_config_cache: join(base, 'cache'),
    npm_config_userconfig: join(base, 'user.npmrc'),
    npm_config_globalconfig: join(base, 'global.npmrc'),
    npm_config_registry: 'https://registry.invalid/',
    npm_config_update_notifier: 'false',
  };
  return (args, cwd) => spawnSync('npm', [
    ...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--global=false', '--prefix', prefix,
  ], { cwd, env, encoding: 'utf8', timeout: 30_000 });
}

export interface Archive { filename: string; version: string }

export function archiveMetadata(output: string): Archive {
  const rows: unknown = JSON.parse(output);
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error('Expected a single package from npm pack.');
  const item: unknown = rows[0];
  if (!item || typeof item !== 'object' || !('filename' in item) || typeof item.filename !== 'string' ||
      !/^[a-zA-Z0-9_@][a-zA-Z0-9_@.+-]*\.tgz$/.test(item.filename) ||
      !('version' in item) || typeof item.version !== 'string' || !item.version) {
    throw new Error('Invalid npm tarball metadata.');
  }
  return {filename: item.filename, version: item.version};
}
