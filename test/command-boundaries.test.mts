import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commands } from '../src/commands/index.ts';
import type { CommandInput, Values } from '../src/commands/dispatch.ts';
import { resolveCommandOutputSchema } from '../src/commands/schemas.ts';
import { openRunStore } from '../src/run/store.ts';

function input(values: Values, ...positionals: string[]): CommandInput {
  return { launcher: undefined, machine: undefined, values, positionals,
    out: () => assert.fail('unexpected output'), print: () => assert.fail('unexpected print') };
}

void test('volume actions require exact arguments and keep the default store absent on listing', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sbx-volume-default-')));
  const original = process.env['HOME'];
  t.after(async () => {
    if (original === undefined) delete process.env['HOME'];
    else process.env['HOME'] = original;
    await rm(home, { recursive: true, force: true });
  });
  process.env['HOME'] = home;
  const tree = join(home, 'tree');
  await mkdir(tree);
  const volume = commands.get('volume');
  assert.equal(volume.validate?.({}, ['ls']), true);
  assert.equal(volume.validate?.({}, ['ls', 'extra']), false);
  assert.equal(volume.validate?.({ 'docker-socket': 'unused' }, ['ls']), false);
  assert.equal(volume.validate?.({}, ['inspect']), false);
  assert.equal(volume.validate?.({ confirm: 'no' }, ['inspect', 'data']), false);
  assert.equal(volume.validate?.({}, ['rm', 'data']), false);
  assert.equal(volume.validate?.({ confirm: 'id' }, ['rm', 'data']), true);
  await assert.rejects(async () => volume.execute(input({ tree }, 'other')), /Expected a volume action/);
  assert.deepEqual(await volume.execute(input({ tree }, 'ls')), { version: 1, volumes: [] });
  const store = join(home, 'store');
  await mkdir(store, { mode: 0o700 });
  await openRunStore(store, { initialize: true });
  await writeFile(join(tree, 'sandbox.yaml'), 'apiVersion: sandbox/v1alpha2\ndefaultProfile: 123\n');
  await assert.rejects(async () => volume.execute(input({ tree, 'run-store': store }, 'inspect', 'data')), { code: 'VOLUME_MISMATCH' });
  await writeFile(join(tree, 'file'), '');
  process.env['HOME'] = join(tree, 'file');
  await assert.rejects(async () => volume.execute(input({ tree }, 'ls')), { code: 'ENOTDIR' });
});

void test('command policy checks distinguish validation, missing actions and failing run reports', async () => {
  const trust = commands.get('trust');
  for (const values of [{ 'linked-root': ['x'] }, { 'exec-dir': ['y'] }, { compose: 'x' }, { config: 'x' },
    { profile: 'x' }, { input: ['x'] }, { 'plugin-store': 'x' }]) assert.equal(trust.validate?.(values, ['revoke']), false);
  assert.equal(trust.validate?.({}, []), true);
  await assert.rejects(async () => trust.execute(input({})), /Expected a trust action/);
  const plugin = commands.get('plugin');
  await assert.rejects(async () => plugin.execute(input({}, 'add')), /plugin name or directory/);
  await assert.rejects(async () => plugin.execute(input({}, 'invalid', 'value')), /plugin action/);
  const exit = commands.get('ls').exitCode;
  assert.ok(exit);
  const failure = { code: 'PENDING', message: 'pending' };
  for (const issues of [[], [failure]]) {
    const code = issues.length ? 1 : 0;
    const removal = { version: 1, issues };
    const collection = { version: 1, results: [{ id: 'sample', issues }] };
    const checks = { version: 1, checks: [{ status: code ? 'failed' : 'passed' }] };
    assert.equal(exit(removal), code);
    assert.equal(exit(collection), code);
    assert.equal(exit(checks), code);
  }
  assert.equal(exit(undefined), 0);
  for (const command of ['status', 'check', 'logs', 'down', 'volume', 'gc']) {
    assert.equal(resolveCommandOutputSchema(command).key, command);
  }
  assert.equal(resolveCommandOutputSchema('providers', ['test']).key, 'providersTest');
  assert.equal(resolveCommandOutputSchema('providers', ['ls']).key, 'providersLs');
  assert.equal(resolveCommandOutputSchema('init', [], { detect: true }).key, 'initDetected');
  assert.equal(resolveCommandOutputSchema('init').key, 'initPlain');
});
