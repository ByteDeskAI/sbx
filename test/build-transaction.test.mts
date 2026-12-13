import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { outputTransaction, withBuildLock } from '../src/run/builds.ts';

void test('an interrupted output replacement restores prior files and removes new ones', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-transaction-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = join(root, 'first');
  const second = join(root, 'second');
  const backup = join(root, 'backup');
  await writeFile(first, 'previous');
  await assert.rejects(outputTransaction(root, [first, second], backup, async () => {
    await writeFile(first, 'partial');
    await writeFile(second, 'partial');
    throw new Error('interrupted');
  }), /interrupted/);
  assert.equal(await readFile(first, 'utf8'), 'previous');
  await assert.rejects(readFile(second), {code: 'ENOENT'});
  await assert.rejects(readFile(join(backup, 'pending.json')), {code: 'ENOENT'});
  assert.equal(await outputTransaction(root, [first], backup, async (stage) => {
    await writeFile(join(stage, 'first'), 'ready');
    return true;
  }), true);
  assert.equal(await readFile(first, 'utf8'), 'ready');
});

void test('build coordination excludes a second publisher and releases the lock after failure', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-lock-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(withBuildLock(root, async () => {
    await assert.rejects(withBuildLock(root, () => assert.fail('second publisher ran')), {code: 'BUILD_BUSY'});
    throw new Error('interrupted');
  }), /interrupted/);
  assert.equal(await withBuildLock(root, () => 'next'), 'next');
});
