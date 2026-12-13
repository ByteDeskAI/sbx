import { createHash } from 'node:crypto';
import { availableTargets, detectionIds, notification, voice } from './roles.ts';
import { validScan, validRedaction, validSecrets, verdict } from './enforcement.ts';
import { consumers, network } from './bindings.ts';
import { redact as redactString } from '../detect/facts.js';
import { DiscoveryError } from '../errors.ts';
import { RunError } from '../run/errors.ts';
import { runVersion, scopedTree } from '../run/store.js';
import { readSettings } from '../wiring/settings.ts';
import {
  invokeProviderRecord, resolveOrderedProviders, resolveSingletonProvider, resolveSpiHome,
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
  const singleton = await resolveSingletonProvider(spi.spiHome, consumers.discovery.contract, { ...consumers.discovery, env: machine.env });

  let detectedIds = [];
  const harnesses = Object.create(null);
  let ok = false;
  let transport = null;

  if (singleton.provider) {
    const call = await invokeProviderRecord(singleton.provider, 'detect', { scope: 'global', repoRoot: root ?? null }, { roots });
    const ids = call.ok && detectionIds(call.result);
    if (ids) {
      ok = true;
      transport = call.transport ?? null;
      detectedIds = ids;
      if (isMap(call.result.harnesses)) {
        for (const [id, info] of Object.entries(call.result.harnesses)) {
          if (isMap(info)) harnesses[id] = { ...info, id };
        }
      }
    }
  }

  // Merge collection contributors from `harness-catalog@1` with per-provider error isolation.
  const catalogProviders = await resolveOrderedProviders(spi.spiHome, consumers.catalog.contract, consumers.catalog);
  const catalogDefinitions = [];
  const included = new Set();
  for (const rec of catalogProviders) {
    try {
      const res = await invokeProviderRecord(rec, 'list-definitions', {}, { roots });
      const defs = res.ok && Array.isArray(res.result?.definitions) ? res.result.definitions : [];
      for (const def of defs) {
        if (!isMap(def) || typeof def.id !== 'string' || !def.id || included.has(def.id) ||
            typeof def.name !== 'string' || (def.binaries !== undefined &&
              (!Array.isArray(def.binaries) || !def.binaries.every(item => typeof item === 'string')))) continue;
        included.add(def.id);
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
  const resolved = await resolveSingletonProvider(spi.spiHome, consumers.invocation.contract, { ...consumers.invocation, env: machine.env });
  if (!resolved.provider) return { ok: false, provider: null, targets: [], defaultTarget: null };
  const outcome = await invokeProviderRecord(resolved.provider, 'list-targets', {}, {
    roots: root ? [root] : [],
    timeoutMs: 5_000,
    signal,
  });
  const selection = outcome.ok && availableTargets(outcome.result);
  if (!selection) return { ok: false, provider: resolved.provider.descriptor.id, targets: [], defaultTarget: null };
  return {
    ok: true,
    provider: resolved.provider.descriptor.id,
    binding: providerKey(resolved.provider),
    ...selection,
  };
}

function providerKey(record) {
  return createHash('sha256').update(JSON.stringify(record.descriptor)).digest('hex');
}

export async function invokeSpiAgent({ target, binding, prompt, root, machine = {}, timeoutMs = 30_000, signal } = {}) {
  const spi = await readSpiSettings(root, machine);
  if (!spi.invocation) {
    throw new DiscoveryError('AGENT_UNAVAILABLE', 'SPI agent invocation is disabled in settings.');
  }
  const resolved = await resolveSingletonProvider(spi.spiHome, consumers.invocation.contract, { ...consumers.invocation, env: machine.env });
  if (!resolved.provider || (binding !== undefined && providerKey(resolved.provider) !== binding)) {
    throw new DiscoveryError('AGENT_UNAVAILABLE', 'The selected invocation provider is no longer available.');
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
  if (!isMap(reply) || reply.ok !== true || reply.target !== target || reply.truncated === true || typeof reply.output !== 'string') {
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
  return applyDlp(scrubValue(current), { root, machine, channel, signal });
}

// Apply the configured stages to the complete prompt after assembling locally scrubbed inputs.
export async function applyDlp(current, { root, machine, channel, signal }) {
  const spi = await readSpiSettings(root, machine);
  if (!spi.dlp) return current;

  const stages = await resolveOrderedProviders(spi.spiHome, consumers.dlp.contract, consumers.dlp);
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
    if (!scan.ok || !validScan(scan.result)) {
      throw new DiscoveryError('DLP_UNAVAILABLE', `DLP provider "${stage.descriptor.id}" failed during scan-payload.`);
    }
    if (scan.result.decision !== 'allow') {
      throw new DiscoveryError('DLP_DENIED', scan.result.reason ?? `DLP provider "${stage.descriptor.id}" blocked outbound payload.`);
    }
    const redacted = await invokeProviderRecord(
      stage,
      'redact-payload',
      { payload: isMap(current) ? current : { value: current }, replacement: '[redacted]', direction: 'egress', channel },
      { roots, timeoutMs: 5_000, signal },
    );
    if (!redacted.ok || !validRedaction(redacted.result)) {
      throw new DiscoveryError('DLP_UNAVAILABLE', `DLP provider "${stage.descriptor.id}" failed during redact-payload.`);
    }
    const { changed, clean, redactedPayload, redactedText } = redacted.result;
    if (!clean || (!changed && !scan.result.clean)) {
      throw new DiscoveryError('DLP_DENIED', 'DLP did not confirm a clean outbound payload.');
    }
    if (!changed) continue;
    if (isMap(current) && isMap(redactedPayload)) current = redactedPayload;
    else if (typeof current === 'string' && typeof redactedText === 'string') current = redactedText;
    else if (!isMap(current) && isMap(redactedPayload) && Object.hasOwn(redactedPayload, 'value') &&
        typeof redactedPayload.value === typeof current && Array.isArray(redactedPayload.value) === Array.isArray(current)) {
      current = redactedPayload.value;
    } else {
      throw new DiscoveryError('DLP_UNAVAILABLE', 'DLP supplied no usable replacement.');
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
  const resolved = await resolveSingletonProvider(spi.spiHome, consumers.secrets.contract, { ...consumers.secrets, env: machine.env });
  if (!resolved.provider) {
    throw new RunError('SECRET_UNAVAILABLE', 'No secret-provider@0.1 provider is registered.');
  }
  const outcome = await invokeProviderRecord(
    resolved.provider,
    'resolve-env',
    { names: unique, namespace, repoRoot: root ?? null },
    { roots: root ? [root] : [], timeoutMs: 10_000, signal },
  );
  if (!outcome.ok || !validSecrets(outcome.result)) {
    throw new RunError('SECRET_UNAVAILABLE', 'Secret provider failed to resolve secrets.');
  }
  const map = new Map();
  for (const name of unique) {
    const val = outcome.result.env[name];
    if (!outcome.result.resolvedNames.includes(name) || outcome.result.missingNames?.includes(name) ||
        !Object.hasOwn(outcome.result.env, name) || typeof val !== 'string') {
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
  const stages = await resolveOrderedProviders(spi.spiHome, consumers.command.contract, consumers.command);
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
    if (!outcome.ok || !verdict(outcome.result)) {
      throw new RunError('POLICY_UNAVAILABLE', `Policy guard "${stage.descriptor.id}" did not answer.`, { step });
    }
    if (outcome.result.decision !== 'allow') {
      throw new RunError('POLICY_DENIED', outcome.result.reason ?? `Policy guard "${stage.descriptor.id}" denied command execution.`, { step });
    }
  }
}

export async function enforceNetworkPolicy({ url, method = 'GET', root, machine = {}, step, signal } = {}) {
  const spi = await readSpiSettings(root, machine);
  if (!spi.policyGuard) return;
  const stages = await resolveOrderedProviders(spi.spiHome, network.contract, network);
  if (!stages.length) {
    throw new RunError('POLICY_UNAVAILABLE', 'No policy guard covers HTTP checks.', { step });
  }
  const roots = root ? [root] : [];
  for (const stage of stages) {
    const outcome = await invokeProviderRecord(
      stage,
      'evaluate-network',
      { url, method },
      { roots, timeoutMs: 5_000, signal },
    );
    if (!outcome.ok || !verdict(outcome.result)) {
      throw new RunError('POLICY_UNAVAILABLE', `Policy guard "${stage.descriptor.id}" did not answer.`, { step });
    }
    if (outcome.result.decision !== 'allow') {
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
  const resolved = await resolveSingletonProvider(spi.spiHome, consumers.voice.contract, { ...consumers.voice, env: machine.env, preferredId });
  if (!resolved.provider) return null;
  const outcome = await invokeProviderRecord(
    resolved.provider,
    'render-directives',
    {},
    { roots: root ? [root] : [], timeoutMs: 4_000, signal },
  );
  if (!outcome.ok || !voice(outcome.result)) return null;
  return { provider: resolved.provider.descriptor.id, directives: outcome.result.systemPrompt.trim() };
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
  const resolved = await resolveSingletonProvider(spi.spiHome, consumers.messaging.contract, { ...consumers.messaging, env: machine.env });
  if (!resolved.provider) return { sent: false };

  const text = event.type === 'status'
    ? `Sandbox run ${event.run} moved to ${event.to}.`
    : `Sandbox run ${event.run} had a failing check (${event.checks.filter((c) => c.status === 'failed').map((c) => c.id).join(', ')}).`;

  const outcome = await invokeProviderRecord(
    resolved.provider,
    'send',
    notification(spi.messaging.recipient, text, event.run, event.generation),
    { roots: root ? [root] : [], timeoutMs: 4_000 },
  );
  return { sent: outcome.ok === true && outcome.result?.delivered === true, provider: resolved.provider.descriptor.id };
}

export { handleContextProviderRequest, provideWorkspaceContext } from './context.ts';

/**
 * Status summary of all Harness SPI contracts consumed and provided by `sbx`.
 */
/** @param {{tree?:string|undefined, machine?:import("../wiring/contracts.ts").Machine|undefined}} [options] */
export async function spiStatusReport({ tree, machine = {} } = {}) {
  const root = await scopedTree(tree);
  const spi = await readSpiSettings(root, machine);
  const discovery = await discoverHarnesses({ root, machine });

  const contracts = [];
  for (const spec of Object.values(consumers)) {
    const { contract, cardinality, setting, failMode } = spec;
    const enabled = setting === 'messaging' ? spi.messaging.enabled : Boolean(spi[setting]);
    const common = { contract, role: 'consumer', cardinality, failMode, enabled };
    if (cardinality === 'singleton') {
      const preferredId = setting === 'voiceProfile' && typeof spi.voiceProfile === 'string' ? spi.voiceProfile : undefined;
      const res = await resolveSingletonProvider(spi.spiHome, contract, { ...spec, env: machine.env, preferredId });
      contracts.push({ ...common, provider: res.provider?.descriptor.id ?? null, tier: res.tier });
    } else {
      const list = await resolveOrderedProviders(spi.spiHome, contract, spec);
      const providers = list.map((r) => r.descriptor.id);
      if (spec === consumers.command) {
        const networkProviders = await resolveOrderedProviders(spi.spiHome, contract, network);
        contracts.push({ ...common, providers, coverage: {
          'evaluate-command': providers, 'evaluate-network': networkProviders.map(r => r.descriptor.id),
        } });
      } else contracts.push({ ...common, providers });
    }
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
