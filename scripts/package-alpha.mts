import { stagePackage } from '../tools/build.mts';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { archiveMetadata, localEnv, localNpm } from './local-npm.mts';

const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
export interface Outcome {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error | undefined;
}
export interface PackageTools {
  pack(scratch: string): Promise<Outcome>;
  verify(scratch: string, tarball: string, command: string[]): Outcome;
}
export interface PackageCommand {
  readonly args: readonly string[];
  readonly out: (line: string) => void;
  readonly error: (line: string) => void;
}
export type PackageExit = 0 | 1 | 2;

const localTools: PackageTools = {
  async pack(scratch): Promise<Outcome> {
    const npm = await localNpm(join(scratch, 'home'), join(scratch, 'prefix'));
    const stage = await stagePackage({ parent: scratch });
    return npm(['pack', '--json', '--pack-destination', scratch, '.'], stage);
  },
  verify(scratch, tarball, command): Outcome {
    return spawnSync(process.execPath, command, {
      cwd: root,
      env: { ...localEnv(scratch), SBX_TEST_TARBALL: tarball },
      encoding: 'utf8',
      timeout: 240_000,
    });
  },
};

async function build(directory: string, tools: PackageTools, out: PackageCommand['out']): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), 'workbench-release-'));
  const created: string[] = [];
  try {
    const packed = await tools.pack(scratch);
    if (packed.error || packed.status !== 0) throw new Error(packed.error?.message ?? packed.stderr.trim());
    const { filename, version } = archiveMetadata(packed.stdout);
    const tarball = join(scratch, filename);
    const sha256 = createHash('sha256').update(await readFile(tarball)).digest('hex');
    const command = ['--test', 'test/package.test.mts'];
    const verification = tools.verify(scratch, tarball, command);
    const output = ((verification.stdout ?? '') + (verification.stderr ?? '')).trim();
    if (verification.error || verification.status !== 0) {
      throw new Error(`Installed verification failed (exit ${verification.status}).\n${verification.error ?? ''}\n${output}`);
    }
    const record = {
      artifact: filename,
      version,
      sha256,
      host: { platform: process.platform, arch: process.arch, release: release(), node: process.version },
      verification: {
        command: 'node ' + command.join(' '),
        exitCode: verification.status,
        output,
      },
    };
    const digestFile = filename + '.sha256';
    await Promise.all([
      writeFile(join(scratch, digestFile), sha256 + '  ' + filename + '\n'),
      writeFile(join(scratch, 'installation.json'), JSON.stringify(record, null, 2) + '\n'),
    ]);
    await mkdir(directory, { recursive: true });
    for (const file of [filename, digestFile, 'installation.json']) {
      const target = join(directory, file);
      await copyFile(join(scratch, file), target, constants.COPYFILE_EXCL);
      created.push(target);
    }
    out(created.join('\n'));
  } catch (error) {
    await Promise.all(created.map((path) => rm(path)));
    throw error;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function packageCommand(input: PackageCommand, tools: PackageTools = localTools): Promise<PackageExit> {
  const [destination, ...extra] = input.args;
  if (!destination || extra.length || await realpath(process.cwd()) !== root) {
    input.error('Run node scripts/package-alpha.mts <release-directory> from the product checkout.');
    return 2;
  }
  if (!process.versions.node.startsWith('24.')) {
    input.error('Packaging requires Node.js 24.');
    return 2;
  }
  try {
    await build(resolve(destination), tools, input.out);
    return 0;
  } catch (error) {
    input.error(error instanceof Error ? error.message : 'Package verification failed.');
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await packageCommand({ args: process.argv.slice(2), out: console.log, error: console.error });
}
