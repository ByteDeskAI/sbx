import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';

const lines = async (url: URL) => (await readFile(url, 'utf8')).trimEnd().split('\n').length;

void test('the run runtime stays a short list of steps over small stage modules', async () => {
  const runtime = new URL('../src/run/runtime.ts', import.meta.url);
  const stages = new URL('../src/run/stages/', import.meta.url);
  assert.ok(await lines(runtime) < 200, 'src/run/runtime.ts has 200 lines or more');
  const files = (await readdir(stages)).filter((name) => name.endsWith(".ts"));
  assert.ok(files.length > 0);
  for (const name of files) {
    assert.ok(await lines(new URL(name, stages)) <= 220, 'src/run/stages/' + name + ' has more than 220 lines');
  }
  const { listRuns, runWorkloads } = await import('../src/run/runtime.ts');
  assert.equal(typeof listRuns, 'function');
  assert.equal(typeof runWorkloads, 'function');
});
