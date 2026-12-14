import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readTree } from '../src/tree.ts';

const invalid = { code: 'INVALID_GIT_METADATA' };
const revision = 'a'.repeat(40);
const longRevision = 'b'.repeat(64);

async function directory(t: TestContext): Promise<string> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-tree-')));
  t.after(() => rm(base, { force: true, recursive: true }));
  return base;
}

void test('tree selection resolves directory aliases and rejects files and absent roots', async t => {
  const base = await directory(t);
  const root = join(base, 'tree');
  const alias = join(base, 'alias');
  const file = join(base, 'file');
  await mkdir(root);
  await symlink(root, alias);
  await writeFile(file, 'data');
  assert.deepEqual(await readTree(alias), { root, kind: 'directory' });
  for (const path of [file, join(file, 'child'), join(base, 'absent')]) {
    await assert.rejects(readTree(path), { code: 'TREE_NOT_FOUND' });
  }
  await symlink(file, join(root, '.git'));
  await assert.rejects(readTree(root), invalid);
  const loop = join(base, 'loop');
  await symlink(loop, loop);
  await assert.rejects(readTree(loop), { code: 'ELOOP' });
});

void test('detached, packed, unborn and loose HEAD revisions retain exact identity', async t => {
  const root = await directory(t);
  const gitDir = join(root, '.git');
  const head = join(gitDir, 'HEAD');
  const ref = 'refs/heads/main';
  await mkdir(join(gitDir, 'refs/heads'), { recursive: true });
  const check = async (value: string | null) => assert.deepEqual(await readTree(root), {
    kind: 'git', root, git: { gitDir, commonDir: gitDir, linked: false, revision: value },
  });
  for (const value of [revision, longRevision]) {
    await writeFile(head, value + '\n');
    await check(value);
  }
  await writeFile(head, 'ref: ' + ref);
  await check(null);
  const packed = join(gitDir, 'packed-refs');
  await writeFile(packed, ['# pack-refs', 'bad ' + ref, revision + ' refs/heads/main2', '^' + revision].join('\n'));
  await check(null);
  await writeFile(packed, revision + ' ' + ref);
  await check(revision);
  await writeFile(join(gitDir, ref), longRevision);
  await check(longRevision);
  await writeFile(join(gitDir, ref), 'bad');
  await assert.rejects(readTree(root), invalid);
  await rm(join(gitDir, ref));
  await symlink(packed, join(gitDir, ref));
  await assert.rejects(readTree(root), invalid);
});

void test('malformed references and redirected HEAD metadata are refused', async t => {
  const root = await directory(t);
  const gitDir = join(root, '.git');
  const head = join(gitDir, 'HEAD');
  await mkdir(gitDir);
  await assert.rejects(readTree(root), invalid);
  for (const value of ['', 'not-a-ref', 'ref: HEAD', ...['bad name', 'bad..path', 'bad.', 'a//b', '.start', 'a.lock', 'a@{b']
    .map(name => 'ref: refs/heads/' + name)]) {
    await writeFile(head, value);
    await assert.rejects(readTree(root), invalid, value);
  }
  await rm(head);
  await writeFile(join(root, 'target'), revision);
  await symlink(join(root, 'target'), head);
  await assert.rejects(readTree(root), invalid);
});

void test('linked worktree reads shared branches and local refs only after verifying both pointers', async t => {
  const base = await directory(t);
  const root = join(base, 'linked tree');
  const marker = join(root, '.git');
  const commonDir = join(base, 'common');
  const gitDir = join(commonDir, 'worktrees', 'linked');
  await mkdir(root);
  for (const value of ['bad', 'gitdir: ../wrong/link', 'gitdir: ../missing/worktrees/link']) {
    await writeFile(marker, value);
    await assert.rejects(readTree(root), invalid);
  }
  await writeFile(marker, 'gitdir: ' + relative(root, gitDir));
  await mkdir(gitDir, { recursive: true });
  await assert.rejects(readTree(root), invalid);
  const backlink = join(gitDir, 'gitdir');
  const shared = join(gitDir, 'commondir');
  await writeFile(backlink, relative(gitDir, marker));
  await assert.rejects(readTree(root), invalid);
  await writeFile(shared, '../..');
  await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main');
  await writeFile(join(commonDir, 'packed-refs'), revision + ' refs/heads/main');
  const check = async (value: string | null) => assert.deepEqual(await readTree(root), {
    kind: 'git', root, git: { gitDir, commonDir, linked: true, revision: value },
  });
  await check(revision);
  for (const group of ['bisect', 'rewritten', 'worktree']) {
    const ref = 'refs/' + group + '/topic';
    await writeFile(join(gitDir, 'HEAD'), 'ref: ' + ref);
    await writeFile(join(commonDir, 'packed-refs'), revision + ' ' + ref);
    await check(null);
    await mkdir(join(gitDir, 'refs', group), { recursive: true });
    await writeFile(join(gitDir, ref), longRevision);
    await check(longRevision);
  }
  await writeFile(shared, '..');
  await assert.rejects(readTree(root), invalid);
  await writeFile(shared, '../..');
  for (const other of [root, shared, join(base, 'missing')]) {
    await writeFile(backlink, other);
    await assert.rejects(readTree(root), invalid);
  }
  await writeFile(marker, 'gitdir: ../common/worktrees/alias');
  await symlink(gitDir, join(commonDir, 'worktrees/alias'));
  await assert.rejects(readTree(root), invalid);
});
