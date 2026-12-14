import assert from 'node:assert/strict';
import test from 'node:test';
import { promptAgent } from '../src/agent/acp.ts';
import { agentGateways, parseHarnessOrder } from '../src/agent/index.ts';

void test('the ACP gateway rejects an absent command before opening a process', async () => {
  await assert.rejects(agentGateways.get('acp').ask({prompt: ''}), {code: 'AGENT_UNAVAILABLE'});
  await assert.rejects(promptAgent({command: [], prompt: ''}), {code: 'AGENT_START'});
  assert.deepEqual(parseHarnessOrder(undefined, [' alpha, beta ', 'alpha', '']), ['alpha', 'beta']);
  assert.deepEqual(parseHarnessOrder(' first ', ['second']), ['first']);
});

void test('invalid ACP envelopes and uncorrelated replies never complete a pending call', async () => {
  const base = {jsonrpc: '2.0', id: 1};
  const result = {protocolVersion: 1};
  for (const [frame, code] of [
    [null, 'AGENT_PROTOCOL'],
    [{...base, result, id: '1'}, 'AGENT_PROTOCOL'],
    [{...base, result, id: 2}, 'AGENT_PROTOCOL'],
    [{...base, result, error: null}, 'AGENT_PROTOCOL'],
    [{...base, error: null}, 'AGENT_ERROR'],
    [{...base, result: {}}, 'AGENT_RESPONSE'],
    [{...base, method: 'session/request_permission', id: null}, 'AGENT_PROTOCOL'],
  ] as const) {
    const command = [process.execPath, '-e', 'process.stdin.once("data", () => console.log(process.argv[1]))', JSON.stringify(frame)];
    await assert.rejects(promptAgent({command, prompt: 'unused'}), {code});
  }
});
