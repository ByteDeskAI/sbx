import type { Listeners, Session } from './methods.ts';
import type { PluginProvider } from './provider.ts';

interface Leader { guard: number; monitor: number }
interface Handle extends Leader { pid: number }
interface EvidenceOptions { callMs?: number }
interface Evidence {
  readonly type: string;
  readonly plugin: PluginProvider<'evidence'>['plugin'];
  listenerOwned(handle: Handle, port: number, signal?: AbortSignal): Promise<boolean>;
  close(): Promise<void>;
}
import { pluginLimits } from './host.ts';

const unknown = () => new Error('Incomplete listener ownership evidence.');

// The plug-in reports what it saw. The core decides: the guard leads its own group under the
// run's monitor, something listens, and every listener is in that group.
export function ownedBy({ guard, monitor }: Leader, { complete, leader, listeners }: Listeners): boolean {
  if (!complete || !leader) throw unknown();
  if (!listeners.length) return false;
  if (leader.pid !== guard || leader.group !== guard || leader.parent !== monitor) throw unknown();
  return listeners.every(({ group }) => group === guard);
}

/**
 * The evidence port, filled by an installed evidence plug-in. Only a well-formed positive answer
 * counts as owned. A plug-in that hangs, exits, or answers anything else leaves the answer unknown,
 * which every caller treats as not owned.
 */
export function pluginEvidence(provider: PluginProvider<'evidence'>, { callMs = 1_500 }: EvidenceOptions = {}): Evidence {
  let opening: Promise<Session<'evidence'>> | undefined;
  async function drop() {
    const dead = opening;
    opening = undefined;
    await (await dead?.catch(() => undefined))?.close();
  }
  return {
    type: provider.type, plugin: provider.plugin,
    async listenerOwned({ guard, monitor, pid }, port, signal) {
      if (signal?.aborted) throw unknown();
      let reply;
      try {
        const session = await (opening ??= provider.open());
        reply = await session.listeners({ port, handle: { guard, monitor, pid } }, { timeoutMs: Math.min(callMs, pluginLimits.callMs) });
      } catch {
        await drop();
        throw unknown();
      }
      if (signal?.aborted) throw unknown();
      return ownedBy({ guard, monitor }, reply);
    },
    close: drop,
  };
}
