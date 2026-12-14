import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Machine, SpiSettings } from '../src/wiring/contracts.ts';
import type { DataObject } from '../src/compose/yaml.ts';
import { consumers, network } from '../src/spi/bindings.ts';
import {
  applyDlp, discoverHarnesses, enforceCommandPolicy, enforceNetworkPolicy, invokeSpiAgent,
  listInvocationTargets, publishRunNotification, resolveVoiceDirectives, sanitizeForAi,
} from '../src/spi/contracts.ts';

const fixture = fileURLToPath(new URL('./fixtures/spi-reply.mts', import.meta.url));
type Replies = Readonly<Record<string, DataObject | 'TIMEOUT' | 'UNAVAILABLE'>>;
interface Scope {
  machine: Machine;
  register(role: keyof typeof consumers, replies: Replies): Promise<void>;
}
async function setup(t: TestContext, spi: SpiSettings): Promise<Scope> {
  const configHome = await mkdtemp(join(tmpdir(), 'spi-contracts-'));
  t.after(() => rm(configHome, { recursive: true, force: true }));
  const spiHome = join(configHome, 'harness-spi');
  await mkdir(join(configHome, 'sbx'));
  await writeFile(join(configHome, 'sbx/config.yaml'), JSON.stringify({ apiVersion: 'sbx.config/v1alpha1', spi }));
  return {
    machine: { configHome, spiHome, env: {} },
    async register(role, replies): Promise<void> {
      const spec = consumers[role];
      const directory = join(spiHome, 'contracts', spec.contract, 'providers');
      await mkdir(directory, { recursive: true });
      const args = [fixture];
      for (const [op, result] of Object.entries(replies)) {
        const outcome = typeof result === 'string'
          ? { ok: false, error: { code: result, message: 'fixture error', retryable: false } }
          : { ok: true, result };
        args.push(op, JSON.stringify(outcome).slice(1, -1));
      }
      await writeFile(join(directory, 'fixture.json'), JSON.stringify({
        id: 'fixture', contract: spec.contract, contractVersion: spec.contractRange.slice(1),
        features: [...spec.requiredFeatures, ...(role === 'command' ? network.requiredFeatures : [])],
        exec: { command: process.execPath, args },
      }));
    },
  };
}

void test('disabled discovery and invocation ignore registrations and preserve local sanitization', async t => {
  const { machine } = await setup(t, { discovery: false, invocation: false });
  assert.equal((await discoverHarnesses({ machine })).tier, 'disabled');
  assert.deepEqual((await listInvocationTargets({ machine })).targets, []);
  await assert.rejects(invokeSpiAgent({ machine, prompt: 'fixture', target: 'demo' }), { code: 'AGENT_UNAVAILABLE' });
  const workloads = [null, {}, { environment: [null, { name: 'A' }, { name: 'B', value: 'sample' }] }];
  const sanitized = await sanitizeForAi({ workloads }, { machine, scrubInventoryEnv: true });
  assert.ok(sanitized && typeof sanitized === 'object');
  assert.equal(Object.getPrototypeOf(sanitized), null);
  assert.deepEqual(structuredClone(sanitized), {
    workloads: [null, {}, { environment: [null, { name: 'A' }, { name: 'B', value: '[redacted]' }] }],
  });
  assert.match(JSON.stringify(workloads), /sample/);
});

void test('catalog contributors enrich detected entries and discard invalid definitions independently', async t => {
  const { machine, register } = await setup(t, {});
  await register('discovery', { detect: { detectedIds: ['local'], harnesses: { local: { detected: true } } } });
  await register('catalog', { 'list-definitions': { definitions: [
    null, {}, { id: '' }, { id: 'bad', name: false }, { id: 'bad', name: 'Bad', binaries: [7] },
    { id: 'bad', name: 'Bad', binaries: true }, { id: 'local', name: 'Existing', metadata: { label: 'local' } },
    { id: 'new', name: 'New', adapter: 'adapter', metadata: { label: 'new' } }, { id: 'new', name: 'Duplicate' },
  ] } });
  const result = await discoverHarnesses({ machine });
  assert.deepEqual(result.detectedIds, ['local']);
  assert.deepEqual(result.catalogDefinitions.map(def => def['id']), ['local', 'new']);
  assert.deepEqual(result.harnesses['local']?.['metadata'], { label: 'local' });
  assert.deepEqual(result.harnesses['new'], { id: 'new', displayName: 'New', adapter: 'adapter',
    metadata: { label: 'new' }, binaries: [], detected: false, catalogSource: 'fixture' });
});

void test('invocation distinguishes unavailable targets, transport errors and incomplete replies', async t => {
  const { machine, register } = await setup(t, {});
  const request = { machine, target: 'demo', prompt: 'fixture' };
  const valid = { ok: true, target: 'demo', output: 'answer' };
  await register('invocation', { 'list-targets': { targets: [{}] }, 'invoke-turn': valid });
  assert.equal((await listInvocationTargets({ machine })).ok, false);
  await assert.rejects(invokeSpiAgent({ ...request, binding: 'stale' }), { code: 'AGENT_UNAVAILABLE' });
  assert.equal((await invokeSpiAgent(request)).text, 'answer');
  for (const reply of ['TIMEOUT', 'UNAVAILABLE', { ...valid, truncated: true },
    { ...valid, target: 'other' }, { ...valid, output: false }, { ...valid, ok: false }] as const) {
    await register('invocation', { 'invoke-turn': reply });
    const code = reply === 'TIMEOUT' ? 'AGENT_TIMEOUT' : reply === 'UNAVAILABLE' ? 'AGENT_ERROR' : 'AGENT_RESPONSE';
    await assert.rejects(invokeSpiAgent(request), { code });
  }
});

void test('outbound data requires a clean replacement compatible with its original shape', async t => {
  const { machine, register } = await setup(t, { dlp: true });
  const apply = (scan: DataObject, redaction: DataObject) =>
    register('dlp', { 'scan-payload': scan, 'redact-payload': redaction });
  const clean = { clean: true, findings: [], findingCount: 0 };
  const allow = { ...clean, decision: 'allow' };
  const changed = { ...clean, changed: true };
  const denied = { code: 'DLP_DENIED' };
  const unavailable = { code: 'DLP_UNAVAILABLE' };
  await apply({ ...allow, decision: 'deny' }, changed);
  await assert.rejects(applyDlp('sample', { machine }), denied);
  await apply(allow, { ...changed, clean: false });
  await assert.rejects(applyDlp('sample', { machine }), denied);
  await apply({ ...allow, clean: false }, { ...changed, changed: false });
  await assert.rejects(applyDlp('sample', { machine }), denied);
  await apply(allow, { ...changed, changed: false });
  assert.equal(await applyDlp('sample', { machine }), 'sample');
  await apply(allow, { ...changed, redactedText: 'edited' });
  assert.equal(await applyDlp('sample', { machine }), 'edited');
  await assert.rejects(applyDlp({}, { machine }), unavailable);
  await apply(allow, { ...changed, redactedPayload: { value: ['edited'] } });
  assert.deepEqual(await applyDlp(['sample'], { machine }), ['edited']);
  for (const payload of [false, 'sample', null]) await assert.rejects(applyDlp(payload, { machine }), unavailable);
  await apply(allow, { ...changed, redactedPayload: {} });
  await assert.rejects(applyDlp(['sample'], { machine }), unavailable);
  await apply(allow, { ...changed, findingCount: 1 });
  await assert.rejects(applyDlp('sample', { machine }), unavailable);
});

void test('command and network guards distinguish unavailable and non-allow responses', async t => {
  const { machine, register } = await setup(t, { policyGuard: true });
  const command = () => enforceCommandPolicy({ machine, step: 'probe', executable: 'fixture' });
  const http = () => enforceNetworkPolicy({ machine, step: 'probe', url: 'https://example.invalid/' });
  for (const check of [command, http]) await assert.rejects(check(), { code: 'POLICY_UNAVAILABLE' });
  for (const decision of ['allow', 'ask', 'deny', 'invalid']) {
    await register('command', { 'evaluate-command': { decision }, 'evaluate-network': { decision } });
    for (const check of [command, http]) {
      if (decision === 'allow') await check();
      else await assert.rejects(check(), { code: decision === 'invalid' ? 'POLICY_UNAVAILABLE' : 'POLICY_DENIED' });
    }
  }
});

void test('optional voice and notification providers handle absent and malformed results', async t => {
  const { machine, register } = await setup(t, { voiceProfile: true, messaging: { enabled: true, recipient: 'test' } });
  const failed = { id: 'http', status: 'failed' };
  const notify = (status: string) => publishRunNotification({ machine,
    event: { type: 'check', run: 'test', checks: [{ ...failed, status }] } });
  assert.equal(await resolveVoiceDirectives({ machine }), null);
  assert.deepEqual(await notify('failed'), { sent: false });
  await register('voice', { 'render-directives': { systemPrompt: 'incomplete' } });
  assert.equal(await resolveVoiceDirectives({ machine }), null);
  await register('messaging', { send: { delivered: true } });
  assert.deepEqual(await notify('passed'), { sent: false });
  assert.deepEqual(await notify('failed'), { sent: true, provider: 'fixture' });
  await register('messaging', { send: {} });
  assert.deepEqual(await notify('failed'), { sent: false, provider: 'fixture' });
});

void test('detected harnesses prefer absolute verified commands and otherwise use available invocation targets', async t => {
  const { resolveHarnessChain, agentGateways } = await import('../src/agent/index.ts');
  const { machine, register } = await setup(t, {});
  const targets = [{ id: 'remote', harness: 'fallback', status: 'ready' }];
  await register('invocation', { 'list-targets': { targets, defaultTarget: 'remote' },
    'invoke-turn': { ok: true, target: 'remote', output: 'fixture' } });
  const chain = await resolveHarnessChain(undefined, machine);
  const first = chain.candidates[0];
  assert.ok(first?.available);
  assert.equal(first.id, 'remote');
  assert.equal((await first.gateway.ask({ ...first, prompt: 'test' })).text, 'fixture');
  await assert.rejects(agentGateways.get('spi').ask({ machine, prompt: 'test' }), { code: 'AGENT_RESPONSE' });
  await register('discovery', { detect: { detectedIds: ['local', 'fallback', 'bad', 'relative'], harnesses: {
    local: { metadata: { acpCommand: [process.execPath] } },
    fallback: { metadata: { acpCommand: [join(tmpdir(), 'sbx-nonexistent-fixture')] } },
    bad: { metadata: { acpCommand: [false] } }, relative: { metadata: { acpCommand: ['relative'] } },
  } } });
  const selected = await resolveHarnessChain(undefined, machine);
  assert.deepEqual(selected.candidates.map(item => item.available ? item.gateway.type : item.code),
    ['acp', 'spi', 'AGENT_NONE', 'AGENT_NONE']);
});

void test('an empty resolve request needs no provider and duplicate names are resolved once', async t => {
  const { resolveRunSecrets } = await import('../src/spi/contracts.ts');
  const { machine, register } = await setup(t, { secrets: true });
  assert.deepEqual(await resolveRunSecrets([]), new Map());
  await assert.rejects(resolveRunSecrets(['DEMO'], { machine }), { code: 'SECRET_UNAVAILABLE' });
  await register('secrets', { 'resolve-env': { backend: 'fixture', resolvedNames: ['DEMO'], env: { DEMO: 'synthetic' } } });
  assert.deepEqual(await resolveRunSecrets(['DEMO', 'DEMO'], { machine }), new Map([['DEMO', 'synthetic']]));
});
