import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { detect } from '../src/detect/index.ts';

void test('fallback suggestions send only documents allowed for the receiving harness', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sbx-allow-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const tree = join(home, 'project');
  await mkdir(tree);
  await mkdir(join(home, 'sbx'));
  await writeFile(join(tree, 'README.md'), 'public instructions');
  await writeFile(join(tree, 'extra.md'), 'primary-only content');
  const fixture = fileURLToPath(new URL('./fixtures/agents/agent.mts', import.meta.url));
  const first = join(home, 'first.json');
  const second = join(home, 'second.json');
  await writeFile(join(home, 'sbx/config.yaml'), JSON.stringify({
    apiVersion: 'sbx.config/v1alpha1',
    ai: { harnesses: {
      primary: { type: 'acp', command: [process.execPath, fixture, 'garbage', first], allow: ['/extra.md'] },
      fallback: { type: 'acp', command: [process.execPath, fixture, 'ok', second] },
    } },
  }));
  const report = await detect({ tree, machine: { configHome: home }, suggest: true, harnessOrFirstAvailable: ['primary', 'fallback'] });
  assert.match(await readFile(first, 'utf8'), /primary-only content/);
  const received = await readFile(second, 'utf8');
  assert.match(received, /public instructions/);
  assert.doesNotMatch(received, /extra\.md|primary-only content/);
  assert.deepEqual(report.agent?.files.map(item => item.file), ['README.md']);
  assert.equal(report.agent?.facts, 2);
});
