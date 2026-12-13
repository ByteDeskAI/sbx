import { stagePackage } from '../tools/build.mts';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { release, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localEnv, localNpm } from './local-npm.js';

const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
const [destination, ...extra] = process.argv.slice(2);

async function build(directory) {
  const scratch = await mkdtemp(join(tmpdir(), 'workbench-release-'));
  const created = [];
  try {
    const npm = await localNpm(join(scratch, 'home'), join(scratch, 'prefix'));
    const stage = await stagePackage({ parent: scratch });
    const packed = npm(['pack', '--json', '--pack-destination', scratch, '.'], stage);
    if (packed.error || packed.status !== 0) throw new Error(packed.error?.message ?? packed.stderr.trim());
    const [{ filename, version }] = JSON.parse(packed.stdout);
    if (basename(filename) !== filename || !filename.endsWith('.tgz')) throw new Error('Invalid npm tarball name.');
    const tarball = join(scratch, filename);
    const sha256 = createHash('sha256').update(await readFile(tarball)).digest('hex');
    const command = ['--test', 'test/package.test.js'];
    const verification = spawnSync(process.execPath, command, {
      cwd: root,
      env: { ...localEnv(scratch), SBX_TEST_TARBALL: tarball },
      encoding: 'utf8',
      timeout: 240_000,
    });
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
    console.log(created.join('\n'));
  } catch (error) {
    await Promise.all(created.map((path) => rm(path)));
    throw error;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (!destination || extra.length || await realpath(process.cwd()) !== root) {
  console.error('Run node scripts/package-alpha.js <release-directory> from the product checkout.');
  process.exitCode = 2;
} else if (!process.versions.node.startsWith('24.')) {
  console.error('Packaging requires Node.js 24.');
  process.exitCode = 2;
} else {
  try {
    await build(resolve(destination));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
