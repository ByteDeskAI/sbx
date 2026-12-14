import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import {
  packageCommand,
  type PackageCommand,
  type PackageTools,
  type Outcome,
} from '../scripts/package-alpha.mts';

const filename = 'fixture.tgz';
const ok: Outcome = { status: 0, stdout: 'verified', stderr: '' };
async function fixture(t: TestContext) {
  const dest = await mkdtemp(join(tmpdir(), 'sbx-package-output-'));
  t.after(() => rm(dest, { recursive: true, force: true }));
  const out: string[] = [],
    errors: string[] = [],
    scratch: string[] = [];
  const input: PackageCommand = {
    args: [dest],
    out: (line) => out.push(line),
    error: (line) => errors.push(line),
  };
  const tools: PackageTools = {
    async pack(root): Promise<Outcome> {
      scratch.push(root);
      await writeFile(join(root, filename), 'fixture');
      return { ...ok, stdout: JSON.stringify([{ filename, version: '1.0.0' }]) };
    },
    verify(root, tarball, command): Outcome {
      assert.equal(tarball, join(root, filename));
      assert.deepEqual(command, ['--test', 'test/package.test.mts']);
      return ok;
    },
  };
  return { dest, out, errors, scratch, input, tools };
}

void test('local package command validates arguments before touching output', async (t) => {
  const { dest, input, tools, errors, scratch } = await fixture(t);
  for (const args of [[], [dest, 'other']]) assert.equal(await packageCommand({ ...input, args }, tools), 2);
  assert.deepEqual(scratch, []);
  assert.equal(errors.length, 2);
  assert.deepEqual(await readdir(dest), []);
});

void test('verified package output is exclusive and rolls back only new files', async (t) => {
  const { dest, input, tools, out, errors, scratch } = await fixture(t);
  const record = join(dest, 'installation.json');
  await writeFile(record, 'keep');
  assert.equal(await packageCommand(input, tools), 1);
  assert.match(errors[0] ?? '', /EEXIST/);
  assert.deepEqual(out, []);
  assert.deepEqual(await readdir(dest), ['installation.json']);
  assert.equal(await readFile(record, 'utf8'), 'keep');
  await rm(record);
  assert.equal(await packageCommand(input, tools), 0);
  assert.deepEqual(out, [
    [filename, filename + '.sha256', 'installation.json'].map((file) => join(dest, file)).join('\n'),
  ]);
  assert.equal(
    await readFile(join(dest, filename + '.sha256'), 'utf8'),
    createHash('sha256').update('fixture').digest('hex') + '  ' + filename + '\n',
  );
  assert.match(await readFile(record, 'utf8'), /"output": "verified"/);
  for (const path of scratch) await assert.rejects(readdir(path), { code: 'ENOENT' });
});

void test('packing and installed verification failures publish no files', async (t) => {
  const { dest, input, tools, errors, out } = await fixture(t);
  for (const fail of [
    { ...ok, status: 1, stderr: 'failed' },
    { ...ok, status: null, error: new Error('timeout') },
  ]) {
    assert.equal(await packageCommand(input, { ...tools, pack: async () => fail }), 1);
    assert.match(errors.pop() ?? '', /failed|timeout/);
    assert.equal(await packageCommand(input, { ...tools, verify: () => fail }), 1);
    assert.match(errors.pop() ?? '', /Installed verification failed/);
  }
  assert.deepEqual(out, []);
  assert.deepEqual(await readdir(dest), []);
});
