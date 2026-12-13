interface Git { gitDir: string; commonDir: string; linked: boolean; revision: string | null }
export type Tree = {root: string; kind: 'directory'} | {root: string; kind: 'git'; git: Git};
import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { DiscoveryError } from './errors.ts';
import { readText } from './files.ts';

const revisionPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const gitLocation = { file: '.git', line: 1, column: 1 };

function invalidGit() {
  return new DiscoveryError('INVALID_GIT_METADATA', 'Git worktree metadata is malformed or inconsistent.', gitLocation);
}

async function readGitFile(path: string, maxBytes = 4096): Promise<string | null> {
  try {
    // Git metadata files are ordinary files, even when the worktree has a gitdir pointer.
    if (await realpath(path) !== path) throw invalidGit();
    return (await readText(path, maxBytes, gitLocation)).trim();
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') throw error;
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function revisionAt(gitDir: string, commonDir: string): Promise<string | null> {
  const head = await readGitFile(join(gitDir, 'HEAD'));
  if (!head) throw invalidGit();
  if (revisionPattern.test(head)) return head;
  const prefix = 'ref: ';
  const ref = head.slice(prefix.length);
  if (!head.startsWith(prefix) || !ref.startsWith('refs/') ||
      /[\x00-\x20\x7f~^:?*\[\\]|\.\.|@\{/.test(ref) || ref.endsWith('.') ||
      ref.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))) {
    throw invalidGit();
  }
  // Git keeps these refs per worktree. Branch refs are shared through the common directory.
  const local = /^refs\/(?:bisect|rewritten|worktree)\//.test(ref);
  const loose = await readGitFile(join(local ? gitDir : commonDir, ref));
  if (loose !== null) {
    if (!revisionPattern.test(loose)) throw invalidGit();
    return loose;
  }
  if (local) return null;
  const packed = await readGitFile(join(commonDir, 'packed-refs'), 4 * 1024 * 1024);
  for (const line of packed?.split('\n') ?? []) {
    const [revision, name] = line.split(' ');
    if (revision && name === ref && revisionPattern.test(revision)) return revision;
  }
  return null;
}

async function gitAt(root: string): Promise<Git | null> {
  const marker = join(root, '.git');
  let info;
  try {
    info = await lstat(marker);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') throw error;
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (info.isDirectory()) {
    return { gitDir: marker, commonDir: marker, linked: false, revision: await revisionAt(marker, marker) };
  }
  if (!info.isFile()) throw invalidGit();

  const pointer = await readGitFile(marker);
  const match = /^gitdir: ([^\r\n\0]+)$/.exec(pointer ?? '');
  if (!match?.[1]) throw invalidGit();
  const pointerPath = resolve(root, match[1]);
  const registry = dirname(pointerPath);
  if (basename(registry) !== 'worktrees') throw invalidGit();
  try {
    if (!(await lstat(dirname(registry))).isDirectory()) throw invalidGit();
    const commonDir = await realpath(dirname(registry));
    const worktrees = join(commonDir, 'worktrees');
    const gitDir = join(worktrees, basename(pointerPath));
    for (const directory of [worktrees, gitDir]) {
      if (await realpath(directory) !== directory || !(await lstat(directory)).isDirectory()) throw invalidGit();
    }
    const backlink = await readGitFile(join(gitDir, 'gitdir'));
    const shared = await readGitFile(join(gitDir, 'commondir'));
    if (!backlink || !shared) throw invalidGit();
    const registeredMarker = resolve(gitDir, backlink);
    if (!(await lstat(registeredMarker)).isFile() || await realpath(registeredMarker) !== marker ||
        await realpath(resolve(gitDir, shared)) !== commonDir) throw invalidGit();
    return { gitDir, commonDir, linked: true, revision: await revisionAt(gitDir, commonDir) };
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') throw error;
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw invalidGit();
    throw error;
  }
}

export async function readTree(path: string): Promise<Tree> {
  let root;
  try {
    root = await realpath(path);
    if (!(await stat(root)).isDirectory()) root = undefined;
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') throw error;
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  if (!root) throw new DiscoveryError('TREE_NOT_FOUND', 'The selected tree must be an existing directory.');
  const git = await gitAt(root);
  return git ? { root, kind: 'git', git } : { root, kind: 'directory' };
}
