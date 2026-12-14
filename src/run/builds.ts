import type { BigIntStats } from 'node:fs';
type Paths = readonly string[];
type Visit = (path: string, info: BigIntStats | undefined) => void;
interface Backup { path: string; previous: string; present: boolean }
type Publish = (stage: string) => Promise<boolean>;
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { isWithin } from '../files.ts';
import { projectPath } from '../plan/config.ts';
import { ownedDirectory } from '../trust/identity.ts';
import { RunError } from './errors.ts';

const absent = (error: unknown): boolean => error instanceof Error && 'code' in error &&
  (error.code === 'ENOENT' || error.code === 'ENOTDIR');

async function boundedWalk(root: string, paths: Paths, ignore: Paths, visit: Visit, output = false): Promise<void> {
  let entries = 0;
  async function walk(path: string): Promise<void> {
    if (ignore.some((item) => isWithin(item, path))) return;
    const name = basename(path);
    if (name === '.git' || name === '.env' || name.startsWith('.env.')) {
      if (output) throw new RunError('BUILD_OUTPUT_PATH', 'Build outputs cannot contain Git metadata or dotenv files.');
      return;
    }
    if (++entries > 8192) throw new RunError('WATCH_LIMIT', 'The declared paths contain too many entries.');
    const info = await lstat(path, { bigint: true }).catch((error: unknown): undefined => {
      if (!absent(error)) throw error;
    });
    visit(path, info);
    if (!info) return;
    if (info.isSymbolicLink() || !info.isDirectory() && !info.isFile()) {
      throw new RunError('WATCH_PATH', 'Use regular files and directories for build and watch paths.');
    }
    if (info.isDirectory()) {
      for (const entry of (await readdir(path)).sort()) await walk(join(path, entry));
    }
  }
  for (const path of paths) {
    await checkPath(root, path === root ? root : dirname(path));
    await walk(path);
  }
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (error: unknown) => {
    if (absent(error)) return false;
    throw error;
  });
}

async function checkPath(root: string, path: string): Promise<void> {
  if (join(root, await projectPath(root, relative(root, path), 'path', { file: relative(root, path) || '.' }, { future: true })) !== path) {
    throw new RunError('WATCH_PATH', 'A declared path changed its canonical location.');
  }
}

export async function fingerprint(root: string, paths: Paths, ignore: Paths = []): Promise<string> {
  const hash = createHash('sha256');
  await boundedWalk(root, paths, ignore, (path, info) => {
    hash.update(JSON.stringify([path, info?.isFile() ? String(info.ino) : '',
      info?.isFile() ? String(info.size) : '', info?.isFile() ? String(info.mtimeNs) : '',
      info?.isFile() ? String(info.ctimeNs) : '', info?.isDirectory() ?? false]));
  });
  return hash.digest('hex');
}

function checkOutput(root: string, path: string): Promise<void> {
  return boundedWalk(root, [path], [], () => {}, true);
}

export async function withBuildLock<T>(root: string, effect: () => T | Promise<T>): Promise<T> {
  if (!process.getuid) throw new RunError('BUILD_LOCK', 'Build coordination requires a local user identity.');
  const directory = join(tmpdir(), 'workbench-build-locks-' + process.getuid());
  await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => { if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error; });
  const owned = await ownedDirectory(directory, 'BUILD_LOCK');
  const info = await lstat(directory);
  if (!info.isDirectory() || (info.mode & 0o777) !== 0o700) {
    throw new RunError('BUILD_LOCK', 'Build coordination requires a private temporary lock directory.');
  }
  const db = new DatabaseSync(join(owned.path, createHash('sha256').update(root).digest('hex') + '.lock'));
  try {
    try { db.exec('BEGIN IMMEDIATE'); } catch (error) {
      if (error instanceof Error && 'errcode' in error && (error.errcode === 5 || error.errcode === 6)) {
        throw new RunError('BUILD_BUSY', 'Another supervisor is building in this checkout.');
      }
      throw error;
    }
    return await effect();
  } finally {
    db.close();
  }
}

export async function outputTransaction(root: string, paths: Paths, backup: string, effect: Publish): Promise<boolean> {
  await mkdir(backup, { mode: 0o700 });
  let preserve = false;
  try {
    const copies: Backup[] = [];
    const stage = join(backup, 'stage');
    await mkdir(stage, { mode: 0o700 });
    for (const [index, path] of paths.entries()) {
      await checkOutput(root, path);
      const previous = join(backup, String(index));
      const present = await exists(path);
      if (present) await cp(path, previous, { recursive: true, preserveTimestamps: true });
      copies.push({ path, previous, present });
    }
    await writeFile(join(backup, 'pending.json'), JSON.stringify(copies.map(({ path, present }) => ({ path, present }))),
      { flag: 'wx', mode: 0o600, flush: true });
    try {
      const release = await effect(stage);
      if (release) {
        for (const { path } of copies) {
          const staged = join(stage, relative(root, path));
          await checkOutput(stage, staged);
          if (await exists(staged)) {
            await checkPath(root, dirname(path));
            await rm(path, { recursive: true, force: true });
            await mkdir(dirname(path), { recursive: true });
            await cp(staged, path, { recursive: true, preserveTimestamps: true });
          }
          await checkOutput(root, path);
          if (!await exists(path)) {
            throw new RunError('BUILD_OUTPUT_MISSING', 'A successful build did not produce a declared output.');
          }
        }
        await rm(join(backup, 'pending.json'));
        return true;
      }
    } catch (error) {
      await restore();
      throw error;
    }
    await restore();
    return false;

    async function restore(): Promise<void> {
      try {
        for (const { path, previous, present } of copies) {
          const parent = dirname(path);
          await checkPath(root, parent);
          await rm(path, { force: true, recursive: true });
          if (present) {
            await mkdir(parent, { recursive: true });
            await cp(previous, path, { recursive: true, preserveTimestamps: true });
          }
        }
        await rm(join(backup, 'pending.json'));
      } catch {
        preserve = true;
        throw new RunError('BUILD_RESTORE_PENDING', 'Could not restore the previous build outputs. The private backups were retained.');
      }
    }
  } finally {
    if (!preserve) await rm(backup, { force: true, recursive: true });
  }
}
