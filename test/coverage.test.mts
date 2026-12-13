import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { collect, exceedsThreshold, measureSource } from '../tools/coverage.mts';

void test('the coverage gate compares raw counts and refuses an unmeasured metric', () => {
  assert.equal(exceedsThreshold({ covered: 0, total: 0 }), false);
  assert.equal(exceedsThreshold({ covered: 95, total: 100 }), false);
  assert.equal(exceedsThreshold({ covered: 94_999, total: 100_000 }), false);
  assert.equal(exceedsThreshold({ covered: 95_001, total: 100_000 }), true);
});

void test('the coverage preload captures a child process without instrumenting clean environments', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sbx-coverage-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const hook = new URL('../tools/coverage-hook.mts', import.meta.url);
  hook.searchParams.set('output', pathToFileURL(directory).href);
  const source = new URL('../src/errors.ts', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { spawnSync } from 'node:child_process';
    import { DiscoveryError } from ${JSON.stringify(source.href)};
    new DiscoveryError('TEST', 'fixture');
    const isolated = spawnSync(process.execPath, ['-e', 'console.log(Object.keys(process.env).filter(k => k.startsWith("NODE_")))'],
      { env: {}, encoding: 'utf8' });
    process.stdout.write(isolated.stdout);
  `], { env: { NODE_OPTIONS: '--import=' + hook.href }, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), '[]');
  const entries = await readdir(directory);
  assert.equal(entries.length, 1);
  assert.ok(entries[0]);
  const data: unknown = JSON.parse(await readFile(join(directory, entries[0]), 'utf8'));
  assert.ok(Array.isArray(data) && data.some((row: unknown) =>
    row && typeof row === 'object' && 'url' in row && row.url === source.href));
});

void test('production accounting includes unexecuted TypeScript and merges branches across processes', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-metrics-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'raw');
  await mkdir(directory);
  await mkdir(join(root, 'tools'));
  const hook = pathToFileURL(join(root, 'tools/coverage-hook.mts'));
  await copyFile(new URL('../tools/coverage-hook.mts', import.meta.url), hook);
  hook.searchParams.set('output', pathToFileURL(directory).href);
  const path = join(root, 'sample.mts');
  await writeFile(path, 'export function pick(value: boolean): number { return value ? 1 : 2; }\n');
  const source = pathToFileURL(path).href;
  const measurements = ['lines', 'statements', 'functions', 'branches'] as const;
  const empty = (await measureSource(path, [])).toSummary().toJSON();
  for (const metric of measurements) {
    assert.ok(empty[metric].total > 0, metric);
    assert.equal(empty[metric].covered, 0, metric);
  }
  for (const value of [true, false]) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e',
      'import { pick } from ' + JSON.stringify(source) + ';console.log(pick(' + String(value) + '))'],
      { env: { NODE_OPTIONS: '--import=' + hook.href }, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.trim(), value ? '1' : '2');
    const rows = (await collect(directory)).get(source);
    assert.ok(rows);
    assert.equal(rows.length, value ? 1 : 2);
    const actual = (await measureSource(path, rows)).toSummary().toJSON();
    for (const metric of measurements) {
      assert.equal(actual[metric].total, empty[metric].total, metric);
      if (value && metric === 'branches') assert.ok(actual.branches.covered < actual.branches.total);
      else assert.equal(actual[metric].covered, actual[metric].total, metric);
    }
  }
  await writeFile(join(directory, 'invalid.json'), '[{"url":false}]');
  await assert.rejects(collect(directory), /Invalid V8 coverage data/);
});
