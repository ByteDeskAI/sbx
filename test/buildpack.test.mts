import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

const plugin = join(import.meta.dirname, '../plugins/buildpack-image/main.mts');
const jsonrpc = '2.0';
const reference = 'fixture:dev';
const id = 'request';
const image = 'sha256:' + 'a'.repeat(64);

function exchange(home: string, messages: readonly unknown[]): unknown[] {
  const result = spawnSync(process.execPath, [plugin], {
    cwd: home, env: { ...process.env, HOME: home, TMPDIR: home }, encoding: 'utf8',
    input: messages.map(message => JSON.stringify(message) + '\n').join(''), timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split('\n').filter(Boolean).map((line): unknown => JSON.parse(line));
}

function directory(t: TestContext): string {
  const home = mkdtempSync(join(tmpdir(), 'sbx-buildpack-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

void test('buildpack ignores malformed envelopes and notifications and correlates replies', t => {
  const init = { jsonrpc, method: 'initialize' };
  assert.deepEqual(exchange(directory(t), [
    null, 1, {}, { ...init, jsonrpc: '1.0', id }, { jsonrpc, id }, { jsonrpc, method: 5, id },
    init, { ...init, id: {} }, { ...init, id: 0 }, { jsonrpc, id, method: 'unknown' }, { jsonrpc, method: 'shutdown' },
  ]), [
    { jsonrpc, id: 0, result: { protocolVersion: 1, name: 'buildpack-image', methods: ['resolve', 'build'] } },
    { jsonrpc, id, error: { code: -32601, message: 'Unknown method' } },
  ]);
});

void test('buildpack refuses malformed requests before invoking a builder', t => {
  const home = directory(t);
  const invalid = [undefined, null, false, 1, {}, { reference: 0 }, { reference },
    ...[null, [], 2, { docker: true }, { timeoutSeconds: false }, { timeoutSeconds: 'bad' }].map(settings => ({ reference, settings }))];
  const build = { jsonrpc, id, method: 'build' };
  const errors = (message: string) => ({ jsonrpc, id, error: { code: -32000, message } });
  assert.deepEqual(exchange(home, invalid.map(params => ({ ...build, params }))),
    invalid.map(() => errors('Invalid image request.')));
  const contexts = [undefined, null, 1, {}, { directory: 0 }];
  assert.deepEqual(exchange(home, contexts.map(context => ({ ...build, params: { reference, settings: {}, context } }))),
    contexts.map(() => errors('Missing build context.')));
});

void test('buildpack invokes only configured programs and reads back the engine identity', t => {
  const home = directory(t);
  const directoryName = join(home, 'app with spaces');
  const context = { directory: directoryName };
  const builder = join(home, 'builder');
  const docker = join(home, 'inspect');
  const trace = join(home, 'trace');
  const record = '#!/bin/sh\nprintf "%s\\n" "$@" >> "$HOME/trace"\n';
  writeFileSync(builder, record + 'printf "%s\\n" "$DOCKER_HOST" "$BUILDKIT_HOST" >> "$HOME/trace"\n', { mode: 0o700 });
  writeFileSync(docker, record + 'echo ' + image + '\n', { mode: 0o700 });
  const settings = { builder, docker, dockerHost: 'fixture-docker', buildkitHost: 'fixture-buildkit', timeoutSeconds: '10' };
  const inspect = ['image', 'inspect', '--format', '{{.Id}}', reference];
  const reply = [{ jsonrpc, id, result: { id: image } }];
  const expected = [...inspect];
  assert.deepEqual(exchange(home, [{ jsonrpc, id, method: 'resolve', params: { reference, settings: { docker } } }]), reply);
  const pack = ['build', reference, '--path', directoryName, '--pull-policy', 'if-not-present'];
  for (const [options, args] of [
    [{}, pack],
    [{ kind: 'pack', packBuilder: 'builder:dev' }, [...pack, '--builder', 'builder:dev']],
    [{ kind: 'railpack' }, ['build', '--name', reference, directoryName]],
  ] as const) {
    const params = { reference, context, settings: { ...settings, ...options } };
    assert.deepEqual(exchange(home, [{ jsonrpc, id, method: 'build', params }]), reply);
    expected.push(...args, settings.dockerHost, settings.buildkitHost, ...inspect);
  }
  assert.deepEqual(readFileSync(trace, 'utf8').trimEnd().split('\n'), expected);
});

void test('buildpack reports configuration, startup, timeout and identity failures', t => {
  const home = directory(t);
  const docker = join(home, 'fixture');
  const context = { directory: home };
  const check = (method: 'build' | 'resolve', settings: object, message: string, name = reference): void => {
    const params = { reference: name, context, settings };
    assert.deepEqual(exchange(home, [{ jsonrpc, id, method, params }]), [{ jsonrpc, id, error: { code: -32000, message } }]);
  };
  check('build', { kind: 'other' }, '`kind` is pack or railpack.');
  check('build', {}, 'Set `builder` to the absolute path of the builder CLI in machine settings.');
  check('build', { builder: docker }, 'The image reference is not a name.', '-option');
  check('resolve', {}, 'Set `docker` to the absolute path of the docker CLI in machine settings.');
  check('resolve', { docker: 'relative' }, 'Set an absolute program path in machine settings.');
  check('resolve', { docker }, 'The program could not be started.');
  writeFileSync(docker, '#!/bin/sh\nexit 9\n', { mode: 0o700 });
  check('build', { builder: docker }, 'The program ended with exit code 9.');
  writeFileSync(docker, '#!/bin/sh\necho invalid\n');
  check('resolve', { docker }, 'The engine did not report an image ID.');
  writeFileSync(docker, '#!/bin/sh\nexec /bin/sleep 5\n');
  check('resolve', { docker, timeoutSeconds: 0.05 }, 'The program ended with exit code null.');
});
