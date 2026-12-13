import assert from 'node:assert/strict';
import test from 'node:test';
import manifest from '../capabilities.json' with { type: 'json' };
import { consumers, network } from '../src/spi/bindings.ts';
import { decodeResponse } from '../src/spi/wire.ts';
import { invokeExecTransport } from '../src/spi/container.ts';

await test('advertised SPI requirements match the runtime and diagnostic bindings', () => {
  const expected = Object.values(consumers);
  assert.equal(expected.length, manifest.consumes.length);
  for (const { contract, cardinality, requiredFeatures, contractRange } of expected) {
    assert.deepEqual(manifest.consumes.find((entry) => entry.contract === contract),
      { contract, cardinality, contractRange, requiredFeatures, required: false });
  }
  assert.equal(network.contract, consumers.command.contract);
  assert.deepEqual(network.requiredFeatures, ['evaluate-network']);
});

await test('exec accepts exactly one correlated success or failure', () => {
  const response = { spi: '0.2', id: 'request', provider: 'example', ok: true, result: { delivered: true } };
  const read = (line: string): ReturnType<typeof decodeResponse> => decodeResponse(line, response.id, response.provider);
  const frame = JSON.stringify(response);
  assert.deepEqual(read(frame + '\n'), { ok: true, provider: 'example', result: response.result, transport: 'exec' });
  const error = { code: 'UNAVAILABLE', message: 'No service', retryable: true };
  const failed = read(JSON.stringify({ ...response, result: undefined, error, ok: false }));
  assert.ok(!failed.ok);
  assert.deepEqual(failed.error, error);
  for (const line of ['null', '{}', frame.slice(0, -1), frame + '\n' + frame,
    ...[{ id: 'different' }, { provider: 'other' }, { spi: '0.1' }, { ok: undefined },
      { ok: false }, { error }, { result: [] }, { result: null }, { result: undefined }]
      .map((patch) => JSON.stringify({ ...response, ...patch }))]) {
    const decoded = read(line);
    assert.ok(!decoded.ok);
    assert.equal(decoded.error.code, 'PROTOCOL');
  }
});

await test('an already cancelled call ends before provider startup', async () => {
  const result: unknown = await invokeExecTransport({ id: 'cancelled', contract: 'context-provider@1' }, 'collect', {}, { signal: AbortSignal.abort() });
  assert.deepEqual(result, { ok: false, error: { code: 'ABORTED', message: 'SPI invocation aborted.' } });
});

await test('provider registration validates transport shape before selection', async () => {
  const { registered } = await import('../src/spi/registration.ts');
  const contract = 'agent-invocation@0.1';
  const base = { id: 'fixture', contract, features: ['invoke-turn'] };
  assert.ok(registered({ ...base, exec: { command: '/fixture', args: ['run'] } }, contract));
  for (const invalid of [{ priority: 'first' }, { features: 'invoke-turn' }, { exec: { args: [2] } },
    { opRouting: { detect: ['other'] } }, { transports: { state: {} } }]) {
    assert.equal(registered({ ...base, ...invalid }, contract), false);
  }
});

await test('prerelease compatibility uses numerical identifier order and stable ranges', async () => {
  const { satisfiesSemver } = await import('../src/spi/container.ts');
  assert.equal(satisfiesSemver('1.0.0-alpha.10', '>1.0.0-alpha.2'), true);
  assert.equal(satisfiesSemver('1.0.0-alpha.1', '<1.0.0'), false);
  assert.equal(satisfiesSemver('1.0.0-alpha.01', '^1.0.0-alpha.1'), false);
});
