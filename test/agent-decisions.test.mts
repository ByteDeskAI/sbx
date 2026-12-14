import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentBinding, resolveHarnessChain } from '../src/agent/index.ts';
import { buildEnhancePrompt, enhanceCommandOutput, maxEnhancePayloadBytes } from '../src/agent/enhance.ts';
import { resolveCommandOutputSchema } from '../src/commands/schemas.ts';
import { fileURLToPath } from 'node:url';

async function fixture(t: TestContext) {
  const configHome = await mkdtemp(join(tmpdir(), 'sbx-decisions-'));
  t.after(() => rm(configHome, { recursive: true, force: true }));
  await mkdir(join(configHome, 'sbx'));
  const configure = (ai: object) => writeFile(join(configHome, 'sbx/config.yaml'),
    JSON.stringify({ apiVersion: 'sbx.config/v1alpha1', ai }));
  return { machine: { configHome, env: {} }, configure };
}

void test('default and explicit harness selection distinguish disabled, missing and unavailable commands', async t => {
  const { machine, configure } = await fixture(t);
  const choose = async (harness?: string) => (await resolveHarnessChain(undefined, machine, { harness })).candidates[0];
  const refusal = async (id?: string) => {
    const candidate = await choose(id);
    assert.ok(candidate && !candidate.available);
    return candidate.code;
  };
  assert.equal(await refusal(), 'AGENT_NONE');
  assert.equal(await refusal('absent'), 'AGENT_UNAVAILABLE');
  await configure({ agent: { type: 'none' } });
  assert.equal((await choose())?.available, false);
  assert.equal(await refusal('agent'), 'AGENT_NONE');
  await configure({ agent: { type: 'acp', command: [process.execPath] } });
  assert.equal((await choose())?.available, true);
  await configure({ harnesses: { offline: { type: 'none' }, chosen: { type: 'acp', command: [join(machine.configHome, 'missing')] } },
    default: 'chosen' });
  assert.equal((await choose())?.id, 'chosen');
  assert.equal((await choose())?.available, false);
  await configure({ harnesses: { invalid: { type: 'acp' } } });
  await assert.rejects(choose(), { code: 'INVALID_SETTINGS' });
  await configure({ agent: { type: 'spi' } });
  assert.equal((await agentBinding(undefined, machine)).target, 'default');
});

void test('command filtering bounds requests and keeps typed failure evidence across fallback attempts', async t => {
  const { machine, configure } = await fixture(t);
  const schemaDescriptor = resolveCommandOutputSchema('help');
  assert.match(buildEnhancePrompt({ request: {}, originalResponse: '', schemaDescriptor,
    instruction: 'short', voice: { provider: 'sample', directives: 'Use short lines' } }), /Use short lines/);
  const request = { commandName: 'help', machine, prompt: 'compact', schemaDescriptor, result: undefined };
  await assert.rejects(enhanceCommandOutput({ ...request, result: 'x'.repeat(maxEnhancePayloadBytes) }), { code: 'AGENT_LIMIT' });
  const fixturePath = fileURLToPath(new URL('./fixtures/agents/decisions.mts', import.meta.url));
  const agent = (mode: string, text = ' ') => ({ type: 'acp', command: [process.execPath, fixturePath, mode, text] });
  await configure({ harnesses: { blank: agent('blank'), missing: agent('missing'), unfinished: agent('unfinished'),
    invalid: agent('text', 'before {broken} after'), embedded: agent('text', 'before {"invalid":true} after') } });
  await assert.rejects(enhanceCommandOutput({ ...request, harness: 'blank' }), { code: 'AGENT_RESPONSE' });
  const json = { ...request, schemaDescriptor: resolveCommandOutputSchema('help', [], { json: true }) };
  for (const harness of ['blank', 'invalid', 'embedded']) {
    await assert.rejects(enhanceCommandOutput({ ...json, harness }), { code: 'AGENT_RESPONSE' });
  }
  await assert.rejects(enhanceCommandOutput({ ...request, harnessOrFirstAvailable: ['missing', 'unfinished'] }),
    { code: 'AGENT_RESPONSE', message: /missing: AGENT_RESPONSE.*unfinished: AGENT_RESPONSE/ });
});

void test('ACP cancels during startup and bounds unsupported request names and line lengths', async () => {
  const { promptAgent } = await import('../src/agent/acp.ts');
  const script = fileURLToPath(new URL('./fixtures/agents/decisions.mts', import.meta.url));
  const prompt = 'fixture';
  const command = [process.execPath, script, 'requests', 'done'];
  const reply = await promptAgent({ command, prompt });
  assert.equal(reply.text, 'done');
  assert.deepEqual(reply.refused, [{ method: 'session/request_permission', count: 1 }, { method: 'other', count: 2 }]);
  const controller = new AbortController();
  const starting = promptAgent({ command, prompt, signal: controller.signal });
  controller.abort();
  await assert.rejects(starting, { code: 'AGENT_ABORTED' });
  await assert.rejects(promptAgent({ command: [process.execPath, script, 'reply', 'x'.repeat(2048)],
    prompt, limits: { messageBytes: 1024 } }), { code: 'AGENT_LIMIT' });
});
