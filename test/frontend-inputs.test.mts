import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jsonnet } from '../src/frontends/jsonnet.ts';
import { cue } from '../src/frontends/cue.ts';
import { runTool } from '../src/frontends/host.ts';
import { renderConfig, toolVersion } from '../src/frontends/index.ts';
import { walkSources } from '../src/frontends/scan.ts';
import { snapshotContext } from '../src/images/context.ts';
import { defaultLimits, scanTree } from '../src/detect/scan.ts';

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-inputs-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scratch = join(root, 'scratch');
  await mkdir(scratch);
  const tool = join(scratch, 'fake');
  await writeFile(tool, '#!/bin/sh\necho "{}"\n', { mode: 0o700 });
  return { root, scratch, tool, file: join(root, 'input'), location: { file: 'input' }, maxBytes: 4096 };
}

void test('Jsonnet traverses literal imports and rejects incomplete comments, tokens and text blocks', async t => {
  const f = await fixture(t);
  const render = async (text: string) => {
    await writeFile(f.file, text);
    return jsonnet.render(f);
  };
  for (const text of ['/* no end', 'import', 'import path', 'import "no end', '|||\n  content', '|||\n  content\nmissing']) {
    await assert.rejects(render(text), { code: 'FRONTEND_ESCAPE' }, text);
  }
  const source = "/* import 'ignored' */ import @'literal''s'";
  const nested = join(f.root, "literal's");
  await writeFile(nested, 'importbin "file"');
  await assert.rejects(render(source), /importbin/);
  await writeFile(nested, '{}');
  assert.equal(await render(source), '{}\n');
  await assert.rejects(walkSources(f, async () => Array.from({ length: 256 }, (_, i) => join(f.root, String(i)))),
    { code: 'FILE_LIMIT' });
});

void test('CUE only follows packages of a readable root module with regular module files', async t => {
  const f = await fixture(t);
  const directory = join(f.root, 'cue.mod');
  const module = join(directory, 'module.cue');
  await mkdir(directory);
  await writeFile(f.file, 'import "example.org/team/lib"');
  await symlink(f.file, module);
  await assert.rejects(cue.render(f), /links/);
  await rm(module);
  await writeFile(module, 'language: {}');
  await assert.rejects(cue.render(f), /module path/);
  await writeFile(module, 'module: "example.org/team@v0"');
  await mkdir(join(f.root, 'lib', 'folder.cue'), { recursive: true });
  await writeFile(join(f.root, 'lib', 'config.cue'), 'package lib');
  assert.equal(await cue.render(f), '{}\n');
});

void test('frontend discovery and execution classify missing metadata and abnormal exits', async t => {
  const f = await fixture(t);
  await assert.rejects(renderConfig({ ...f, path: f.file }), { code: 'FRONTEND_UNAVAILABLE' });
  assert.equal(await toolVersion('jsonnet', f.tool), null);
  assert.equal(await toolVersion('jsonnet', f.file), null);
  const command = { type: 'fixture', cwd: f.scratch, tool: process.execPath, maxBytes: f.maxBytes };
  await assert.rejects(runTool({ ...command, args: ['-e', 'process.kill(process.pid, "SIGTERM")'] }), /signal SIGTERM/);
  await assert.rejects(runTool({ ...command, args: ['-e', 'process.exit(7)'] }), /exit code 7/);
});

void test('tree scan handles changes between listing and reading and rejects incomplete snapshots', async t => {
  const f = await fixture(t);
  await writeFile(f.file, 'value');
  const scan = await scanTree(f.root, defaultLimits);
  await rm(f.file);
  assert.equal(await scan.read('input'), null);
  await mkdir(f.file);
  assert.equal(await scan.read('input'), null);
  await mkdir(join(f.root, ...Array<string>(defaultLimits.maxDepth + 2).fill('deep')), { recursive: true });
  await assert.rejects(snapshotContext(f.root), { code: 'IMAGE_CONTEXT_LIMIT' });
});

void test('document selection excludes empty and vanished inputs and retains citation accounting', async t => {
  const { allowedFiles, readReply, suggestLimits } = await import('../src/agent/suggest.ts');
  const { root, file } = await fixture(t);
  await writeFile(file, '');
  const path = join(root, 'README.md');
  await writeFile(path, 'gone');
  const scan = await scanTree(root, defaultLimits);
  await rm(path);
  assert.deepEqual((await allowedFiles(scan, ['/input', '/README.md'], suggestLimits)).files, []);
  const fact = { kind: 'port', workload: 'web', port: 1234 };
  const facts = [1, 'a'].map(name => ({ ...fact, source: { file: name, line: 1 } }));
  const result = readReply(JSON.stringify({ facts }), [{ path: 'a', text: '   ' }]);
  assert.equal(result?.facts.length, 1);
  assert.equal(result?.uncited, 1);
});

void test('a disappeared checkout and dangling machine settings are distinct wiring conditions', async t => {
  const { loadWiring } = await import('../src/wiring/index.ts');
  const { readSettings, schemaLocation } = await import('../src/wiring/settings.ts');
  const { root, scratch } = await fixture(t);
  const tree = join(root, 'gone');
  assert.equal((await loadWiring({ tree, configHome: scratch, repo: false })).root, tree);
  await mkdir(join(scratch, 'sbx'));
  const config = join(scratch, 'sbx/config.yaml');
  await symlink(config, config);
  await assert.rejects(readSettings({ root, configHome: scratch }), { code: 'INVALID_FILE' });
  await rm(config);
  await writeFile(config, 'apiVersion: sbx.config/v1alpha1\nai:\n  agent:\n    type: acp\n    command: [/sample, run]\n');
  const settings = await readSettings({ root, configHome: scratch });
  assert.ok(settings.global);
  const at = settings.global.at;
  assert.equal(at('ai', 'agent', 'command', '1', 'detail').line, 5);
  assert.equal(at('ai', 'missing').line, at('ai').line);
  assert.deepEqual(schemaLocation(null, at), at());
});
