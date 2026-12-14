import assert from 'node:assert/strict';
import test from 'node:test';
import { newIdentity } from '../src/domain/identity.ts';
import { availableTargets, detectionIds } from '../src/spi/roles.ts';
import { verdict, validScan, validRedaction, validSecrets } from '../src/spi/enforcement.ts';
import { provideWorkspaceContext, handleContextProviderRequest } from '../src/spi/context.ts';
import { satisfiesSemver } from '../src/spi/container.ts';
import type { PublicRun } from '../src/run/query.ts';

void test('policy, scan and replacement fields must agree with their declared types', () => {
  const policy = { decision: 'ask', verdict: 'ask', provider: 'local', justification: null, reason: 'review',
    ruleId: 'example', failClosed: false };
  assert.ok(verdict(policy));
  for (const key of Object.keys(policy)) assert.equal(verdict({ ...policy, [key]: 42 }), false, key);
  assert.equal(verdict({ ...policy, verdict: 'allow' }), false);
  const finding = { ruleId: 'one', category: 'example', severity: 'medium', message: null, matchPreview: '', path: 'local' };
  const scan = { ...policy, clean: false, findings: [finding], findingCount: 1 };
  for (const severity of ['low', 'medium', 'high', 'critical']) assert.ok(validScan({ ...scan, findings: [{ ...finding, severity }] }));
  for (const key of Object.keys(finding)) assert.equal(validScan({ ...scan, findings: [{ ...finding, [key]: 1 }] }), false, key);
  assert.equal(validScan({ ...scan, findingCount: 0 }), false);
  const replacement = { ...scan, changed: true, redactedText: null, redactedPayload: { text: 'example' } };
  assert.ok(validRedaction(replacement));
  assert.ok(validRedaction({ ...replacement, redactedPayload: null, redactedText: 'result' }));
  for (const key of ['changed', 'redactedText', 'redactedPayload', 'provider']) {
    assert.equal(validRedaction({ ...replacement, [key]: [] }), false, key);
  }
  const result = { backend: 'memory', resolvedNames: ['X'], missingNames: ['Y'], env: { X: 'sample' } };
  assert.ok(validSecrets(result));
  for (const patch of [{ backend: ' ' }, { resolvedNames: [1] }, { missingNames: 1 }, { env: [] }, { env: { X: 1 } }]) {
    assert.equal(validSecrets({ ...result, ...patch }), false);
  }
});

void test('target selection drops unavailable defaults and rejects ambiguous inventory', () => {
  const targets = ['ready', 'degraded', 'unavailable', 'unknown'].map(status => ({ id: status, status, harness: 'local' }));
  for (const preferred of ['ready', 'degraded', 'unknown', 'missing', null]) {
    assert.deepEqual(availableTargets({ targets, defaultTarget: preferred }), {
      targets: targets.slice(0, 2), defaultTarget: preferred === 'ready' || preferred === 'degraded' ? preferred : null,
    });
  }
  assert.deepEqual(availableTargets({ targets: [] }), { targets: [], defaultTarget: null });
  for (const input of [null, {}, { targets: true }, { targets: [null] }, { targets: [...targets, ...targets] },
    { targets, defaultTarget: false }]) assert.equal(availableTargets(input), null);
  const detectedIds = ['a', 'b', 'a'];
  assert.deepEqual(detectionIds({ detectedIds, harnesses: { a: {}, b: {} } }), ['a', 'b']);
  for (const harnesses of [false, [], null, { a: {} }, { a: {}, b: [] }]) assert.equal(detectionIds({ detectedIds, harnesses }), null);
  assert.equal(detectionIds({ detectedIds: ['toString'], harnesses: {} }), null);
  for (const [value, range, ok] of [['alpha', '<beta', true], ['a', '>2', true], ['2', '>a', false], ['rc', '<b', false]] as const) {
    assert.equal(satisfiesSemver('1.2.3-' + value, range[0] + '1.2.3-' + range.slice(1)), ok);
  }
});

void test('context only advertises safe loopback addresses on active runs in the requested tree', async () => {
  const tree = process.cwd();
  const run: PublicRun = { tree, status: 'degraded', createdAt: 0, expiresAt: null, id: newIdentity('run'),
    generation: newIdentity('generation') };
  const listener = { id: 'ui', origin: 'http://127.0.0.1:8080' };
  const endpoint = { host: '127.0.0.1', port: 9001, protocol: 'udp' };
  const context = await provideWorkspaceContext({ repoRoot: tree, query: async () => ({ version: 1, pending: [], runs: [
    { ...run, listeners: [null, { ...listener, id: 'invalid name' }, listener], endpoints: [null, endpoint,
      { ...endpoint, protocol: 'other' }, { ...endpoint, host: 'invalid' }] }, run,
  ] }) });
  assert.equal(context.items[0]?.markdown, ['### Active `sbx` Sandboxes',
    '- Run `' + run.id + '` (degraded) | gateway: ui=http://127.0.0.1:8080 | ports: 127.0.0.1:9001/udp',
    '- Run `' + run.id + '` (degraded)'].join('\n'));
  await assert.rejects(provideWorkspaceContext({ maxTokens: -1 }), TypeError);
  assert.deepEqual(await provideWorkspaceContext({ workspaceRoot: tree, query: async () => ({ version: 1, pending: [], runs: [] }) }), { items: [] });
  const request = { id: 'fixture', spi: '0.2', contract: 'context-provider@1', op: 'collect' };
  assert.ok((await handleContextProviderRequest(JSON.stringify(request))).ok);
  assert.equal((await handleContextProviderRequest(JSON.stringify({ ...request, params: { harness: 4 } }))).ok, false);
});

void test('context input accepts split text but refuses non-byte chunks and preserves explicit retry decisions', async () => {
  const { readContextRequest } = await import('../src/spi/context-input.ts');
  const { decodeResponse } = await import('../src/spi/wire.ts');
  async function* input(last: unknown) {
    yield '{"spi":"0.2","id":"fixture",';
    yield last;
  }
  assert.equal((await readContextRequest(input({}), {})).ok, false);
  const request = input('"contract":"context-provider@1","op":"collect"}');
  assert.equal((await readContextRequest(request, { query: async () => ({ version: 1, runs: [], pending: [] }) })).ok, true);
  for (const retryable of [undefined, false, true]) {
    const error = { code: 'busy', message: 'fixture', ...(retryable === undefined ? {} : { retryable }) };
    const frame = { spi: '0.2', provider: 'local', id: 'test', ok: false, error };
    assert.deepEqual(decodeResponse(JSON.stringify(frame), 'test', 'local'),
      { provider: 'local', transport: 'exec', ok: false, error });
  }
});
