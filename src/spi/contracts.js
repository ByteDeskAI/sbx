import { redact as redactString } from '../detect/facts.js';
import { DiscoveryError } from '../errors.js';
import { RunError } from '../run/errors.js';
import { listRuns } from '../run/runtime.js';
import { runVersion, scopedTree } from '../run/store.js';
import { defaultRunStore } from '../stores.js';
import { readSettings } from '../wiring/settings.js';
import {
  invokeProviderRecord, resolveOrderedProviders, resolveSingletonProvider, resolveSpiHome, spiWireVersion,
} from './container.js';

const isMap = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * @typedef {object} EffectiveSpiSettings
 * @property {boolean} discovery
 * @property {boolean} invocation
 * @property {boolean} dlp
 * @property {boolean} secrets
 * @property {boolean} policyGuard
 * @property {boolean | string} voiceProfile
 * @property {{enabled: boolean, recipient: string}} messaging
 * @property {string} spiHome
 */

/**
 * Reads machine/private `spi` settings (never shared repo `.sbx/config.yaml`).
 *
 * @param {string | undefined} root
 * @param {object} [machine]
 * @returns {Promise<EffectiveSpiSettings>}
 */
export async function readSpiSettings(root, machine = {}) {
  const settings = await readSettings({ root, shared: false, ...machine });
  const merged = {};
  for (const layer of [settings.global, settings.private]) {
    if (isMap(layer?.data?.spi)) Object.assign(merged, layer.data.spi);
  }
  const messaging = isMap(merged.messaging) ? merged.messaging : {};
  return Object.freeze({
    discovery: merged.discovery ?? true,
    invocation: merged.invocation ?? true,
    dlp: merged.dlp === true,
    secrets: merged.secrets === true,
    policyGuard: merged.policyGuard === true,
    voiceProfile: merged.voiceProfile ?? false,
    messaging: Object.freeze({
      enabled: messaging.enabled === true,
      recipient: typeof messaging.recipient === 'string' ? messaging.recipient : '',
    }),
    spiHome: resolveSpiHome(machine),
  });
}

/**
 * 1. Consumes `harness-discovery@1` (singleton) + `harness-catalog@1` (collection), `fail-open`.
 */
export async function discoverHarnesses({ root, machine = {} } = {}) {
  const spi = await readSpiSettings(root, machine);
  if (!spi.discovery) {
    return { ok: false, provider: null, tier: 'disabled', detectedIds: [], harnesses: {}, catalogDefinitions: [] };
  }
  const roots = root ? [root] : [];
  const singleton = await resolveSingletonProvider(spi.spiHome, 'harness-discovery@1', {
    env: machine.env,
    contractRange: '^1.0.0',
    requiredFeatures: ['detect'],
  });

  let detectedIds = [];
  const harnesses = {};
  let ok = false;
  let transport = null;

  if (singleton.provider) {
    const call = await invokeProviderRecord(singleton.provider, 'detect', { scope: 'global', repoRoot: root ?? null }, { roots });
    if (call.ok && isMap(call.result)) {
      ok = true;
      transport = call.transport ?? null;
      detectedIds = Array.isArray(call.result.detectedIds)
        ? call.result.detectedIds.filter((id) => typeof id === 'string')
        : [];
      if (isMap(call.result.harnesses)) {
        for (const [id, info] of Object.entries(call.result.harnesses)) {
          if (isMap(info)) harnesses[id] = { ...info, id };
        }
      }
    }
  }

  // Merge collection contributors from `harness-catalog@1` with per-provider error isolation.
  const catalogProviders = await resolveOrderedProviders(spi.spiHome, 'harness-catalog@1', {
    contractRange: '^1.0.0',
    requiredFeatures: ['list-definitions'],
  });
  const catalogDefinitions = [];
  for (const rec of catalogProviders) {
    try {
      const res = await invokeProviderRecord(rec, 'list-definitions', {}, { roots });
      const defs = Array.isArray(res.result?.definitions) ? res.result.definitions : [];
      for (const def of defs) {
        if (!isMap(def) || typeof def.id !== 'string') continue;
        catalogDefinitions.push(def);
        if (!harnesses[def.id]) {
          harnesses[def.id] = {
            id: def.id,
            displayName: def.name ?? def.id,
            adapter: def.adapter ?? null,
            metadata: isMap(def.metadata) ? def.metadata : null,
            binaries: Array.isArray(def.binaries) ? def.binaries : [],
            detected: false,
            catalogSource: rec.descriptor.id,
          };
        } else if (!harnesses[def.id].metadata && isMap(def.metadata)) {
          harnesses[def.id] = { ...harnesses[def.id], metadata: def.metadata };
        }
      }
    } catch {
      // Collection extension point isolates contributor failures.
    }
  }

  return {
    ok,
    provider: singleton.provider?.descriptor.id ?? null,
    tier: singleton.tier,
    transport,
    detectedIds,
    harnesses,
    catalogDefinitions,
  };
}

/**
 * 2. Consumes `agent-invocation@0.1` (`list-targets` and `invoke-turn`).
 */
export async function listInvocationTargets({ root, machine = {}, signal } = {}) {
  const spi = await readSpiSettings(root, machine);
  if (!spi.invocation) return { ok: false, provider: null, targets: [], defaultTarget: null };
  const resolved = await resolveSingletonProvider(spi.spiHome, 'agent-invocation@0.1', {
    env: machine.env,
    contractRange: '^0.1.0',
    requiredFeatures: ['list-targets', 'invoke-turn'],
  });
  if (!resolved.provider) return { ok: false, provider: null, targets: [], defaultTarget: null };
  const outcome = await invokeProviderRecord(resolved.provider, 'list-targets', {}, {
    roots: root ? [root] : [],
    timeoutMs: 5_000,
    signal,
  });
  if (!outcome.ok || !isMap(outcome.result)) {
    return { ok: false, provider: resolved.provider.descriptor.id, targets: [], defaultTarget: null };
  }
  return {
    ok: true,
    provider: resolved.provider.descriptor.id,
    targets: Array.isArray(outcome.result.targets) ? outcome.result.targets : [],
    defaultTarget: typeof outcome.result.defaultTarget === 'string' ? outcome.result.defaultTarget : null,
  };
}

export async function invokeSpiAgent({ target, prompt, root, machine = {}, timeoutMs = 30_000, signal } = {}) {
  const spi = await readSpiSettings(root, machine);
  if (!spi.invocation) {
    throw new DiscoveryError('AGENT_UNAVAILABLE', 'SPI agent invocation is disabled in settings.');
  }
  const resolved = await resolveSingletonProvider(spi.spiHome, 'agent-invocation@0.1', {
    env: machine.env,
    contractRange: '^0.1.0',
    requiredFeatures: ['invoke-turn'],
  });
  if (!resolved.provider) {
    throw new DiscoveryError('AGENT_UNAVAILABLE', 'No agent-invocation@0.1 provider is registered.');
  }
  const outcome = await invokeProviderRecord(
    resolved.provider,
    'invoke-turn',
    { target, prompt },
    { roots: root ? [root] : [], timeoutMs, signal },
  );
  if (!outcome.ok) {
    const code = outcome.error?.code === 'TIMEOUT' ? 'AGENT_TIMEOUT' : 'AGENT_ERROR';
    throw new DiscoveryError(code, outcome.error?.message ?? `SPI invocation failed for "${target}".`);
  }
  const reply = outcome.result;
  if (!isMap(reply) || reply.ok === false || typeof reply.output !== 'string') {
    throw new DiscoveryError('AGENT_RESPONSE', `SPI agent "${target}" did not return valid text output.`);
  }
  return {
    text: reply.output,
    stopReason: 'end_turn',
    refused: [],
    provider: resolved.provider.descriptor.id,
  };
}

function scrubValue(value, keyHint = '') {
  if (typeof value === 'string') {
    if (/(?:password|passwd|secret|token|credential|api[_-]?key|private[_-]?key)/i.test(keyHint)) {
      return '[redacted]';
    }
    return redactString(value);
  }
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, keyHint));
  if (!isMap(value)) return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = scrubValue(item, key);
  }
  return out;
}

/**
 * 3. Consumes `dlp-sanitizer@0.1` pipeline (`fail-closed` when `spi.dlp` is enabled) with built-in scrubbing baseline.
 */
export async function sanitizeForAi(payload, { root, machine = {}, channel = 'acp', scrubInventoryEnv = false, signal } = {}) {
  let current = structuredClone(payload);
  if (scrubInventoryEnv && isMap(current) && Array.isArray(current.workloads)) {
    current.workloads = current.workloads.map((workload) => {
      if (!isMap(workload) || !Array.isArray(workload.environment)) return workload;
      return {
        ...workload,
        environment: workload.environment.map((row) =>
          isMap(row) && Object.hasOwn(row, 'value') ? { ...row, value: '[redacted]' } : row),
      };
    });
  }
  current = scrubValue(current);

  const spi = await readSpiSettings(root, machine);
  if (!spi.dlp) return current;

  const stages = await resolveOrderedProviders(spi.spiHome, 'dlp-sanitizer@0.1', {
    contractRange: '^0.1.0',
    requiredFeatures: ['scan-payload', 'redact-payload'],
  });
  if (!stages.length) {
    throw new DiscoveryError('DLP_UNAVAILABLE', 'spi.dlp is enabled, but no dlp-sanitizer@0.1 provider is registered.');
  }
  const roots = root ? [root] : [];
  for (const stage of stages) {
    const scan = await invokeProviderRecord(
      stage,
      'scan-payload',
      { payload: isMap(current) ? current : { value: current }, direction: 'egress', channel },
      { roots, timeoutMs: 5_000, signal },
    );
    if (!scan.ok || !isMap(scan.result)) {
      throw new DiscoveryError('DLP_UNAVAILABLE', `DLP provider "${stage.descriptor.id}" failed during scan-payload.`);
    }
    if (scan.result.decision && scan.result.decision !== 'allow') {
      throw new DiscoveryError('DLP_DENIED', scan.result.reason ?? `DLP provider "${stage.descriptor.id}" blocked outbound payload.`);
    }
    const redacted = await invokeProviderRecord(
      stage,
      'redact-payload',
      { payload: isMap(current) ? current : { value: current }, replacement: '[redacted]', direction: 'egress', channel },
      { roots, timeoutMs: 5_000, signal },
    );
    if (!redacted.ok || !isMap(redacted.result)) {
      throw new DiscoveryError('DLP_UNAVAILABLE', `DLP provider "${stage.descriptor.id}" failed during redact-payload.`);
    }
    if (isMap(redacted.result.redactedPayload)) {
      current = isMap(payload) ? redacted.result.redactedPayload : redacted.result.redactedPayload.value;
    } else if (typeof redacted.result.redactedText === 'string' && typeof current === 'string') {
      current = redacted.result.redactedText;
    }
  }
  return current;
}

/**
 * 4. Consumes `secret-provider@0.1` (`fail-closed`, in-memory only) for `${secrets.<NAME>}` references.
 *
 * @param {readonly string[]} names
 * @param {{namespace?: string | null, root?: string, machine?: object, signal?: AbortSignal}} [options]
 * @returns {Promise<Map<string, string>>}
 */
export async function resolveRunSecrets(names, { namespace = null, root, machine = {}, signal } = {}) {
  const unique = [...new Set(names)];
  if (!unique.length) return new Map();
  const spi = await readSpiSettings(root, machine);
  if (!spi.secrets) {
    throw new RunError('SECRET_UNAVAILABLE', 'This plan references ${secrets.*}, which requires spi.secrets: true in machine settings.');
  }
  const resolved = await resolveSingletonProvider(spi.spiHome, 'secret-provider@0.1', {
    env: machine.env,
    contractRange: '^0.1.0',
    requiredFeatures: ['resolve-env'],
  });
  if (!resolved.provider) {
    throw new RunError('SECRET_UNAVAILABLE', 'No secret-provider@0.1 provider is registered.');
  }
  const outcome = await invokeProviderRecord(
    resolved.provider,
    'resolve-env',
    { names: unique, namespace, repoRoot: root ?? null },
    { roots: root ? [root] : [], timeoutMs: 10_000, signal },
  );
  if (!outcome.ok || !isMap(outcome.result) || !isMap(outcome.result.env)) {
    throw new RunError('SECRET_UNAVAILABLE', outcome.error?.message ?? 'Secret provider failed to resolve secrets.');
  }
  const map = new Map();
  for (const name of unique) {
    const val = outcome.result.env[name];
    if (typeof val !== 'string') {
      throw new RunError('SECRET_MISSING', `Secret "${name}" was not supplied by secret-provider@0.1.`);
    }
    map.set(name, val);
  }
  return map;
}

/**
 * 5. Consumes `policy-guard@1` pipeline (`fail-closed` when `spi.policyGuard` is enabled).
 */
export async function enforceCommandPolicy({ executable, args = [], cwd, root, machine = {}, step, signal } = {}) {
  const spi = await readSpiSettings(root, machine);
  if (!spi.policyGuard) return;
  const stages = await resolveOrderedProviders(spi.spiHome, 'policy-guard@1', {
    contractRange: '^1.0.0',
    requiredFeatures: ['evaluate-command'],
  });
  if (!stages.length) {
    throw new RunError('POLICY_UNAVAILABLE', 'spi.policyGuard is enabled, but no policy-guard@1 provider is registered.', { step });
  }
  const commandText = [executable, ...args].join(' ');
  const roots = root ? [root] : [];
  for (const stage of stages) {
    const outcome = await invokeProviderRecord(
      stage,
      'evaluate-command',
      { command: commandText, argv: [executable, ...args], cwd: cwd ?? root ?? null },
      { roots, timeoutMs: 5_000, signal },
    );
    if (!outcome.ok || !isMap(outcome.result)) {
      throw new RunError('POLICY_UNAVAILABLE', `Policy guard "${stage.descriptor.id}" did not answer.`, { step });
    }
    const verdict = outcome.result.verdict ?? outcome.result.decision;
    if (verdict !== 'allow') {
      throw new RunError('POLICY_DENIED', outcome.result.reason ?? `Policy guard "${stage.descriptor.id}" denied command execution.`, { step });
    }
  }
}

export async function enforceNetworkPolicy({ url, method = 'GET', root, machine = {}, step, signal } = {}) {
  const spi = await readSpiSettings(root, machine);
  if (!spi.policyGuard) return;
  const stages = await resolveOrderedProviders(spi.spiHome, 'policy-guard@1', {
    contractRange: '^1.0.0',
    requiredFeatures: ['evaluate-network'],
  });
  // Only stages declaring `evaluate-network` participate in network policy evaluation.
  const roots = root ? [root] : [];
  for (const stage of stages) {
    const outcome = await invokeProviderRecord(
      stage,
      'evaluate-network',
      { url, method },
      { roots, timeoutMs: 5_000, signal },
    );
    if (!outcome.ok || !isMap(outcome.result)) {
      throw new RunError('POLICY_UNAVAILABLE', `Policy guard "${stage.descriptor.id}" did not answer.`, { step });
    }
    const verdict = outcome.result.verdict ?? outcome.result.decision;
    if (verdict !== 'allow') {
      throw new RunError('POLICY_DENIED', outcome.result.reason ?? `Policy guard "${stage.descriptor.id}" denied HTTP check.`, { step });
    }
  }
}

/**
 * 6a. Consumes `voice-profile@0.1` (`fail-open`) to enrich `--acp` prose style directives.
 */
export async function resolveVoiceDirectives({ root, machine = {}, signal } = {}) {
  const spi = await readSpiSettings(root, machine);
  if (!spi.voiceProfile) return null;
  const preferredId = typeof spi.voiceProfile === 'string' ? spi.voiceProfile : undefined;
  const resolved = await resolveSingletonProvider(spi.spiHome, 'voice-profile@0.1', {
    env: machine.env,
    contractRange: '^0.1.0',
    requiredFeatures: ['render-directives'],
    preferredId,
  });
  if (!resolved.provider) return null;
  const outcome = await invokeProviderRecord(
    resolved.provider,
    'render-directives',
    {},
    { roots: root ? [root] : [], timeoutMs: 4_000, signal },
  );
  if (!outcome.ok || !isMap(outcome.result)) return null;
  const directives = outcome.result.directives ?? outcome.result.markdown ?? outcome.result.prompt;
  return typeof directives === 'string' && directives.trim()
    ? { provider: resolved.provider.descriptor.id, directives: directives.trim() }
    : null;
}

/**
 * 6b. Consumes `agent-messaging@1` (`fail-open`) to publish zero-secret run transitions.
 */
export async function publishRunNotification({ event, root, machine = {} } = {}) {
  if (!isMap(event)) return { sent: false };
  if (event.type === 'status' && !['ready', 'degraded', 'failed', 'stopped'].includes(event.to)) {
    return { sent: false };
  }
  if (event.type !== 'status' && !(event.type === 'check' && event.checks?.some((c) => c.status === 'failed'))) {
    return { sent: false };
  }
  const spi = await readSpiSettings(root, machine);
  if (!spi.messaging.enabled || !spi.messaging.recipient) return { sent: false };
  const resolved = await resolveSingletonProvider(spi.spiHome, 'agent-messaging@1', {
    env: machine.env,
    contractRange: '^1.0.0',
    requiredFeatures: ['send'],
  });
  if (!resolved.provider) return { sent: false };

  const text = event.type === 'status'
    ? `Sandbox run ${event.run} moved to ${event.to}${event.reason ? ` (${event.reason})` : ''}.`
    : `Sandbox run ${event.run} had a failing check (${event.checks.filter((c) => c.status === 'failed').map((c) => c.id).join(', ')}).`;

  const outcome = await invokeProviderRecord(
    resolved.provider,
    'send',
    { recipient: spi.messaging.recipient, body: text, message: text },
    { roots: root ? [root] : [], timeoutMs: 4_000 },
  );
  return { sent: Boolean(outcome.ok), provider: resolved.provider.descriptor.id };
}

/**
 * 6c. Provides `context-provider@1` (`collect`), formatting active workspace sandbox runs.
 */
export async function provideWorkspaceContext({ store = defaultRunStore(), repoRoot = null, workspaceRoot = null, maxTokens = 400 } = {}) {
  const budget = Number(maxTokens);
  if (!Number.isInteger(budget) || budget < 0) {
    throw new TypeError('maxTokens must be a non-negative integer');
  }
  if (budget === 0) return { items: [] };
  const tree = repoRoot || workspaceRoot || null;
  let listing;
  try {
    listing = await listRuns({
      store,
      ...(tree ? { tree } : { all: true }),
    });
  } catch {
    return { items: [] };
  }
  const active = (listing.runs ?? []).filter(({ status }) => ['starting', 'ready', 'degraded', 'unknown'].includes(status));
  if (!active.length) return { items: [] };

  const lines = ['### Active `sbx` Sandboxes'];
  for (const run of active.slice(0, 4)) {
    const listeners = (run.listeners ?? []).map((l) => `${l.id}=${l.origin}`).join(', ');
    const endpoints = (run.endpoints ?? []).map((e) => `127.0.0.1:${e.port}->${e.target}/${e.protocol}`).join(', ');
    lines.push(
      `- Run \`${run.id}\` (${run.status})${listeners ? ` | gateway: ${listeners}` : ''}${endpoints ? ` | ports: ${endpoints}` : ''}`,
    );
  }
  const cappedBudget = Math.min(budget, 4_000);
  let markdown = lines.join('\n').slice(0, cappedBudget * 4);
  while (markdown.length > 0 && Math.ceil(Buffer.byteLength(markdown, 'utf8') / 4) > cappedBudget) {
    markdown = markdown.slice(0, -1);
  }
  const tokens = Math.ceil(Buffer.byteLength(markdown, 'utf8') / 4);
  return {
    items: [
      {
        id: 'sbx-active-runs',
        priority: 80,
        tokens,
        markdown,
      },
    ],
  };
}

/**
 * Handles a single `harness-spi` v0.2 NDJSON `exec` request for `context-provider@1`.
 */
export async function handleContextProviderRequest(rawLine, { store = defaultRunStore() } = {}) {
  let req = {};
  try {
    req = JSON.parse(String(rawLine || '{}'));
  } catch {
    return {
      spi: spiWireVersion,
      id: 'invalid',
      ok: false,
      provider: 'sbx-context',
      error: { code: 'INVALID_PARAMS', message: 'Invalid JSON request.', retryable: false },
    };
  }
  const id = typeof req.id === 'string' && req.id ? req.id : 'req';
  if (req.op === 'spi.ping') {
    return {
      spi: spiWireVersion,
      id,
      ok: true,
      provider: 'sbx-context',
      result: { pong: true },
    };
  }
  if (req.op !== 'collect') {
    return {
      spi: spiWireVersion,
      id,
      ok: false,
      provider: 'sbx-context',
      error: { code: 'UNSUPPORTED_OP', message: `Operation "${req.op}" is not supported.`, retryable: false },
    };
  }
  const params = isMap(req.params) ? req.params : {};
  if (params.repoRoot !== undefined && params.repoRoot !== null && typeof params.repoRoot !== 'string') {
    return {
      spi: spiWireVersion,
      id,
      ok: false,
      provider: 'sbx-context',
      error: { code: 'INVALID_PARAMS', message: 'Param "repoRoot" must be a string or null.', retryable: false },
    };
  }
  if (params.maxTokens !== undefined && (!Number.isInteger(params.maxTokens) || params.maxTokens < 0)) {
    return {
      spi: spiWireVersion,
      id,
      ok: false,
      provider: 'sbx-context',
      error: { code: 'INVALID_PARAMS', message: 'Param "maxTokens" must be a non-negative integer.', retryable: false },
    };
  }
  const repoRoot = typeof params.repoRoot === 'string' && params.repoRoot.trim()
    ? params.repoRoot
    : typeof params.workspaceRoot === 'string' && params.workspaceRoot.trim()
      ? params.workspaceRoot
      : null;
  const maxTokens = typeof params.maxTokens === 'number' ? params.maxTokens : 400;
  const result = await provideWorkspaceContext({ store, repoRoot, maxTokens });
  return {
    spi: spiWireVersion,
    id,
    ok: true,
    provider: 'sbx-context',
    result,
  };
}

/**
 * Status summary of all Harness SPI contracts consumed and provided by `sbx`.
 */
export async function spiStatusReport({ tree, machine = {} } = {}) {
  const root = await scopedTree(tree);
  const spi = await readSpiSettings(root, machine);
  const discovery = await discoverHarnesses({ root, machine });

  const singletonSpecs = [
    { contract: 'harness-discovery@1', range: '^1.0.0', features: ['detect'], enabled: spi.discovery, failMode: 'fail-open' },
    { contract: 'agent-invocation@0.1', range: '^0.1.0', features: ['invoke-turn'], enabled: spi.invocation, failMode: 'fail-open' },
    { contract: 'secret-provider@0.1', range: '^0.1.0', features: ['resolve-env'], enabled: spi.secrets, failMode: 'fail-closed' },
    { contract: 'agent-messaging@1', range: '^1.0.0', features: ['send'], enabled: spi.messaging.enabled, failMode: 'fail-open' },
    {
      contract: 'voice-profile@0.1',
      range: '^0.1.0',
      features: ['render-directives'],
      enabled: Boolean(spi.voiceProfile),
      failMode: 'fail-open',
      preferredId: typeof spi.voiceProfile === 'string' ? spi.voiceProfile : undefined,
    },
  ];
  const multiSpecs = [
    { contract: 'harness-catalog@1', cardinality: 'collection', range: '^1.0.0', features: ['list-definitions'], enabled: spi.discovery, failMode: 'fail-open' },
    { contract: 'dlp-sanitizer@0.1', cardinality: 'pipeline', range: '^0.1.0', features: ['scan-payload', 'redact-payload'], enabled: spi.dlp, failMode: 'fail-closed' },
    { contract: 'policy-guard@1', cardinality: 'pipeline', range: '^1.0.0', features: ['evaluate-command'], enabled: spi.policyGuard, failMode: 'fail-closed' },
  ];

  const contracts = [];
  for (const spec of singletonSpecs) {
    const res = await resolveSingletonProvider(spi.spiHome, spec.contract, {
      env: machine.env,
      contractRange: spec.range,
      requiredFeatures: spec.features,
      preferredId: spec.preferredId,
    });
    contracts.push({
      contract: spec.contract,
      role: 'consumer',
      cardinality: 'singleton',
      failMode: spec.failMode,
      enabled: spec.enabled,
      provider: res.provider?.descriptor.id ?? null,
      tier: res.tier,
    });
  }
  for (const spec of multiSpecs) {
    const list = await resolveOrderedProviders(spi.spiHome, spec.contract, {
      contractRange: spec.range,
      requiredFeatures: spec.features,
    });
    contracts.push({
      contract: spec.contract,
      role: 'consumer',
      cardinality: spec.cardinality,
      failMode: spec.failMode,
      enabled: spec.enabled,
      providers: list.map((r) => r.descriptor.id),
    });
  }
  contracts.push({
    contract: 'context-provider@1',
    role: 'provider',
    cardinality: 'collection',
    failMode: 'fail-open',
    enabled: true,
    provider: 'sbx-context',
  });

  return {
    version: runVersion,
    spiHome: spi.spiHome,
    detectedHarnesses: discovery.detectedIds,
    contracts,
  };
}
