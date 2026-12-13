import type { Gateway, Verified, Selection, Chain, Candidate, Binding } from './contracts.ts';
import type { Machine, SettingsLayer, Harness } from '../wiring/contracts.ts';
import type { SourceLocation } from '../errors.ts';
type Locate = (...keys: string[]) => SourceLocation | undefined;
interface Configured { layer: SettingsLayer; spec: Harness }
import { isAbsolute } from 'node:path';
import { DiscoveryError } from '../errors.ts';
import { isWithin } from '../files.ts';
import { createRegistry } from '../providers/registry.ts';
import { discoverHarnesses, invokeSpiAgent, listInvocationTargets } from '../spi/contracts.ts';
import { executableIdentity } from '../trust/identity.ts';
import { readSettings } from '../wiring/settings.ts';
import { promptAgent } from './acp.ts';

/**
 * The agent port. A gateway takes one request and returns the text an agent answered with.
 * It is optional and off by default. Only `--suggest` and `--acp` ask it.
 *
 * Rules every gateway keeps:
 * - The agent is handed text and nothing else: no path, no file access, no terminal, no tool.
 * - Its answer is data. The core checks it against its schema and decides what to keep.
 *
 */
export const agentGateways = createRegistry<Gateway>('agent gateway', ['ask']);

// The default: nothing is started and nothing is asked.
agentGateways.register({ type: 'none', contacts: false, ask: async () => ({ text: '', stopReason: 'none', refused: [] }) });
agentGateways.register({ type: 'acp', contacts: true, async ask(request) {
  if (!request.command) throw new DiscoveryError('AGENT_UNAVAILABLE', 'No ACP command is configured.');
  return promptAgent({...request, command: request.command});
} });
agentGateways.register({
  type: 'spi',
  contacts: true,
  ask: ({ target, binding, prompt, root, machine, limits, signal }) =>
    invokeSpiAgent({ target: target ?? 'default', ...(binding === undefined ? {} : {binding}), prompt, root, machine, timeoutMs: limits?.promptMs ?? 30_000, signal }),
});



async function verifyAcpCommand(root: string | undefined, command: readonly string[] | undefined, at: Locate): Promise<Verified> {
  if (!command?.[0] || !isAbsolute(command[0])) {
    throw new DiscoveryError('INVALID_SETTINGS', 'An acp agent needs a `command` that starts with an absolute path.', at(command ? 'command' : 'type'));
  }
  const outside = (path: string) => {
    if (root && isWithin(root, path)) {
      throw new DiscoveryError('AGENT_UNAVAILABLE', 'An agent program and its arguments must live outside the tree.', at('command'));
    }
  };
  const { path, sha256 } = await executableIdentity(command[0], 'AGENT_UNAVAILABLE', outside, at('command'));
  command.slice(1).filter((argument) => isAbsolute(argument)).forEach(outside);
  return { command: [path, ...command.slice(1)], tool: { path, sha256 } };
}

/**
 * The gateway bound by `ai.agent`. Only machine and private settings may set it, and both live
 * outside the checkout, so a repo can neither turn an agent on nor choose one. The program is an
 * absolute path outside the tree. It is never searched for, and it is hashed before each use.
 */
export async function agentBinding(root: string | undefined, machine: Machine = {}): Promise<Binding> {
  const settings = await readSettings({ ...(root !== undefined && {root}), ...machine });
  const layer = [settings.private, settings.global].find((entry) => entry?.data.ai?.agent);
  if (!layer?.data.ai?.agent) return { gateway: agentGateways.get('none'), allow: [], settings: settings.paths.global };
  const { type, command, allow = [] } = layer.data.ai.agent;
  const at = (...keys: string[]) => layer.at('ai', 'agent', ...keys);
  const gateway = agentGateways.get(type, at('type'));
  if (!gateway.contacts) return { gateway, allow: [], settings: layer.file, location: at() };
  if (type === 'spi') {
    return {
      gateway,
      target: 'default',
      root,
      machine,
      allow,
      settings: layer.file,
      location: at(),
    };
  }
  const verified = await verifyAcpCommand(root, command, at);
  return { gateway, ...verified, allow, settings: layer.file, location: at() };
}

/**
 * Normalizes `--harness` or `--harness-or-first-available` into an ordered list of unique harness IDs.
 *
 * @param {string | undefined} harness
 * @param {readonly string[] | string | undefined} harnessOrFirstAvailable
 * @returns {string[]}
 */
export function parseHarnessOrder(harness?: string, harnessOrFirstAvailable?: Selection['harnessOrFirstAvailable']): string[] {
  if (typeof harness === 'string' && harness.trim()) {
    return [harness.trim()];
  }
  if (harnessOrFirstAvailable !== undefined) {
    const raw = typeof harnessOrFirstAvailable === 'string' ? [harnessOrFirstAvailable] : harnessOrFirstAvailable;
    const items = raw.flatMap((part) => String(part).split(',')).map((item) => item.trim()).filter(Boolean);
    return [...new Set(items)];
  }
  return [];
}

/**
 * Resolves an ordered candidate list of harnesses for Chain-of-Responsibility failover.
 *
 * Precedence per candidate ID:
 * 1. `ai.harnesses.<id>` in private -> machine settings (`type: 'acp' | 'spi' | 'none'`).
 * 2. `ai.agent` when no explicit harness ID was named (or `id === 'agent'`).
 * 3. `harness-discovery@1` + `harness-catalog@1` (`metadata.acpCommand` verified outside tree).
 * 4. `agent-invocation@0.1` (`invoke-turn` target when SPI invocation provider is healthy).
 *
 * @param {string | undefined} root
 * @param {object} [machine]
 * @param {{harness?: string, harnessOrFirstAvailable?: readonly string[] | string}} [selection]
 */
export async function resolveHarnessChain(root: string | undefined, machine: Machine = {}, selection: Selection = {}): Promise<Chain> {
  const settings = await readSettings({ ...(root !== undefined && {root}), ...machine });
  const discovery = await discoverHarnesses({ root, machine });
  const invocation = await listInvocationTargets({ root, machine });

  const configuredHarnesses = new Map<string, Configured>();
  let defaultName = null;
  let legacyAgentLayer = null;
  for (const layer of [settings.global, settings.private]) {
    if (!layer?.data?.ai) continue;
    if (typeof layer.data.ai.default === 'string') defaultName = layer.data.ai.default;
    if (layer.data.ai.agent) legacyAgentLayer = layer;
    for (const [name, spec] of Object.entries(layer.data.ai.harnesses ?? {})) {
      configuredHarnesses.set(name, { spec, layer });
    }
  }

  let requestedOrder = parseHarnessOrder(selection.harness, selection.harnessOrFirstAvailable);
  const explicitSelection = requestedOrder.length > 0;
  if (!requestedOrder.length) {
    if (defaultName) requestedOrder = [defaultName];
    else if (legacyAgentLayer) requestedOrder = ['agent'];
    else if (configuredHarnesses.size) requestedOrder = [...configuredHarnesses.keys()].slice(0, 1);
    else if (discovery.detectedIds.length) requestedOrder = [...discovery.detectedIds];
    else if (invocation.defaultTarget) requestedOrder = [invocation.defaultTarget];
    else requestedOrder = ['agent'];
  }

  const candidates: Candidate[] = [];
  for (const id of requestedOrder) {
    // 1. Named entry in `ai.harnesses.<id>`
    const configured = configuredHarnesses.get(id);
    if (configured) {
      const { spec, layer } = configured;
      const at = (...keys: string[]) => layer.at('ai', 'harnesses', id, ...keys);
      const gateway = agentGateways.get(spec.type, at('type'));
      if (!gateway.contacts) {
        candidates.push({
          id,
          available: false,
          gateway,
          allow: [],
          settings: layer.file,
          location: at(),
          code: 'AGENT_NONE',
          message: `Harness "${id}" is set to type "none" in ${layer.file}.`,
        });
        continue;
      }
      if (spec.type === 'spi') {
        candidates.push({
          id,
          available: true,
          gateway,
          target: spec.target ?? id,
          root,
          machine,
          allow: spec.allow ?? [],
          settings: layer.file,
          location: at(),
        });
        continue;
      }
      try {
        const verified = await verifyAcpCommand(root, spec.command, at);
        candidates.push({
          id,
          available: true,
          gateway,
          ...verified,
          allow: spec.allow ?? [],
          settings: layer.file,
          location: at(),
        });
      } catch (err) {
        if (!(err instanceof Error)) throw err;
        const failure: DiscoveryError | undefined = err instanceof DiscoveryError ? err : undefined;
        if (failure?.code === 'INVALID_SETTINGS') throw err;
        candidates.push({
          id,
          available: false,
          code: failure?.code ?? 'AGENT_UNAVAILABLE',
          message: err.message,
          settings: layer.file,
          location: at(),
        });
      }
      continue;
    }

    // 2. Fallback to `ai.agent` when no explicit named harness was requested (or `id === 'agent'`)
    if ((!explicitSelection || id === 'agent') && legacyAgentLayer) {
      const bound = await agentBinding(root, machine);
      if (!bound.gateway.contacts) {
        candidates.push({
          id,
          available: false,
          gateway: bound.gateway,
          allow: [],
          settings: bound.settings,
          location: bound.location,
          code: 'AGENT_NONE',
          message: `No active agent is configured in ${bound.settings}.`,
        });
      } else {
        candidates.push({ id, available: true, ...bound, root, machine });
      }
      continue;
    }

    // 3. Injected `harness-discovery@1` / `harness-catalog@1` ACP metadata
    const info = discovery.harnesses[id];
    const meta = info?.['metadata'];
    const raw = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta['acpCommand'] : null;
    const acpCmd = Array.isArray(raw) && raw.every(part => typeof part === 'string') ? raw : null;
    if (acpCmd && typeof acpCmd[0] === 'string' && isAbsolute(acpCmd[0])) {
      try {
        const verified = await verifyAcpCommand(root, acpCmd, () => undefined);
        candidates.push({
          id,
          available: true,
          gateway: agentGateways.get('acp'),
          ...verified,
          allow: [],
          settings: settings.paths.global,
          source: 'harness-discovery@1',
        });
        continue;
      } catch {
        // Fall through to SPI invocation check if ACP binary check failed.
      }
    }

    // 4. Injected `agent-invocation@0.1` target
    const targetMatch = invocation.targets.find(t => t.id === id) ?? invocation.targets.find(t => t.harness === id);
    if (targetMatch && invocation.ok) {
      candidates.push({
        id,
        available: true,
        gateway: agentGateways.get('spi'),
        target: targetMatch.id,
        binding: invocation.binding,
        root,
        machine,
        allow: [],
        settings: settings.paths.global,
        source: 'agent-invocation@0.1',
      });
      continue;
    }

    const detectedNote = discovery.detectedIds.length
      ? ` Detected harnesses via harness-discovery@1: ${discovery.detectedIds.join(', ')}.`
      : '';
    candidates.push({
      id,
      available: false,
      settings: settings.paths.global,
      code: explicitSelection ? 'AGENT_UNAVAILABLE' : 'AGENT_NONE',
      message: explicitSelection
        ? `Harness "${id}" is not configured in ${settings.paths.global} (ai.harnesses.${id}) or invocable via Harness SPI.${detectedNote}`
        : `No agent is set up in ${settings.paths.global}.`,
    });
  }

  return { candidates, discovery, settingsPath: settings.paths.global };
}
