import {json} from './json.mts';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fingerprint, outputTransaction } from '../src/run/builds.ts';
async function temp(t: TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-output-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
void test('watch fingerprints ignore output trees and private metadata but observe source changes', async (t) => {
  const tree = await temp(t);
  const generated = join(tree, 'build');
  await mkdir(generated);
  const scan = () => fingerprint(tree, [tree], [generated]);
  const initial = await scan();
  for (const name of ['.env', '.env.dev', '.git', 'build/index']) await writeFile(join(tree, name), 'excluded');
  assert.equal(await scan(), initial);
  await writeFile(join(tree, 'source'), 'v1');
  assert.notEqual(await scan(), initial);
  await symlink(generated, join(tree, 'alias'));
  await assert.rejects(scan(), { code: 'WATCH_PATH' });
});
void test('publishing requires every output and excludes dotenv and Git entries even in nested directories', async (t) => {
  const tree = await temp(t);
  const output = join(tree, 'result');
  const backup = join(tree, 'backup');
  await assert.rejects(
    outputTransaction(tree, [output], backup, async () => true),
    { code: 'BUILD_OUTPUT_MISSING' },
  );
  for (const entry of ['.env.test', '.git', '.env']) {
    await assert.rejects(
      outputTransaction(tree, [output], backup, async (stage) => {
        await mkdir(join(stage, 'result'));
        await writeFile(join(stage, 'result', entry), 'private');
        return true;
      }),
      { code: 'BUILD_OUTPUT_PATH' },
    );
    await assert.rejects(readFile(output), { code: 'ENOENT' });
  }
  assert.equal(
    await outputTransaction(tree, [output], backup, async () => {
      await writeFile(output, 'direct');
      return true;
    }),
    true,
  );
  assert.equal(await readFile(output, 'utf8'), 'direct');
});
void test('failed restore leaves the previous bytes and recovery manifest together', async (t) => {
  const tree = await temp(t);
  const directory = join(tree, 'dist');
  const output = join(directory, 'result');
  const backup = join(tree, 'backup');
  await mkdir(directory);
  await writeFile(output, 'last good');
  await assert.rejects(
    outputTransaction(tree, [output], backup, async () => {
      await rm(directory, { recursive: true });
      await writeFile(directory, 'blocked');
      return false;
    }),
    { code: 'BUILD_RESTORE_PENDING' },
  );
  assert.equal(await readFile(join(backup, '0'), 'utf8'), 'last good');
  assert.deepEqual(json(await readFile(join(backup, 'pending.json'), 'utf8')), [
    { path: output, present: true },
  ]);
  assert.equal(await readFile(directory, 'utf8'), 'blocked');
});
