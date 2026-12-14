import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';

const plugin = join(import.meta.dirname, '../plugins/procfile-reader/main.mts');
const jsonrpc = '2.0';
const read = { jsonrpc, method: 'read' };

function exchange(messages: readonly unknown[]): unknown[] {
  const result = spawnSync(process.execPath, [plugin], {
    encoding: 'utf8', input: messages.map(message => JSON.stringify(message) + '\n').join(''), timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split('\n').filter(Boolean).map((line): unknown => JSON.parse(line));
}

void test('Procfile reader correlates replies and preserves arguments containing colons', () => {
  assert.deepEqual(exchange([
    { jsonrpc, method: 'initialize', id: 'hello' },
    { ...read, id: 0, params: { files: { Procfile: '' } } },
    { ...read, id: 'services', params: { files: { Procfile: ' web :  node\tapp.mjs\nworker: cli --url http://example.invalid:8080\n' } } },
  ]), [
    { jsonrpc, id: 'hello', result: { protocolVersion: 1, name: 'procfile-reader', methods: ['read'] } },
    { jsonrpc, id: 0, result: { workloads: [] } },
    { jsonrpc, id: 'services', result: { workloads: [
      { id: 'web', role: 'service', argv: ['node', 'app.mjs'], location: { file: 'Procfile', line: 1 } },
      { id: 'worker', role: 'service', argv: ['cli', '--url', 'http://example.invalid:8080'], location: { file: 'Procfile', line: 2 } },
    ] } },
  ]);
});

void test('Procfile reader ignores invalid envelopes and returns a distinct error for invalid arguments', () => {
  const bad = [null, 1, {}, { files: null }, { files: true }, { files: {} }, { files: { Procfile: [] } }];
  assert.deepEqual(exchange([
    null, true, {}, { ...read, id: null }, read, { ...read, id: 0, jsonrpc: '1.0' }, { jsonrpc, id: 1 }, { jsonrpc, id: 1, method: 3 },
    { jsonrpc, id: 'unknown', method: 'other' }, ...bad.map((params, id) => ({ ...read, id, params })),
  ]), [
    { jsonrpc, id: 'unknown', error: { code: -32601, message: 'Unknown method' } },
    ...bad.map((_, id) => ({ jsonrpc, id, error: { code: -32602, message: 'Expected Procfile text' } })),
  ]);
});
