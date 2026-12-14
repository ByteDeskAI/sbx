import type { PlanRequest } from '../plan/compiler.ts';
import type { Plan } from '../plan/contracts.ts';
import type { Source } from '../wiring/bindings.ts';

interface DoctorRequest extends PlanRequest { 'docker-socket'?: string }
interface Prerequisite {
  id: string; status: 'ready' | 'missing'; version?: string; required?: string; platform?: string;
  code?: string; instance?: string; source?: Source; message?: string; missing?: ReturnType<typeof missingCapabilities>;
}
export interface Diagnostics {
  version: 1; tree: Plan['inventory']['tree']; profile: Plan['profile']; prerequisites: Prerequisite[];
}
import { compilePlan } from '../plan/compiler.ts';
import { RunError } from './errors.ts';
import { missingCapabilities } from './providers.ts';
import { engineFlags, resolveProviders } from '../wiring/index.ts';

export async function doctor(options: DoctorRequest): Promise<Diagnostics> {
  const plan = await compilePlan(options);
  const prerequisites: Prerequisite[] = [{
    id: 'node', version: process.version, required: '24.x',
    ...(process.versions.node.startsWith('24.') ? { status: 'ready' } : { status: 'missing', code: 'NODE_UNSUPPORTED' }),
  }];
  const usesNative = plan.capabilities.native.length || plan.checks.some(({ argv }) => argv) ||
    plan.instance.listeners.some(({ tls }) => tls !== 'off' && tls.provider) ||
    plan.capabilities.probes.some(({ probe }) => probe.argv);
  if (usesNative) {
    prerequisites.push({
      id: 'native', platform: process.platform,
      ...(['darwin', 'linux'].includes(process.platform)
        ? { status: 'ready' } : { status: 'missing', code: 'NATIVE_PLATFORM_UNSUPPORTED' }),
    });
  }
  if (plan.capabilities.containers.length) {
    const providers = await resolveProviders({
      tree: options.tree, profile: plan.profile.name ?? options.profile, flags: engineFlags(options), pluginStore: options['plugin-store'],
    });
    const { instance, source } = providers.runtime;
    // Settings add the instance and the layer that chose it. A flag or the built-in default reports as before.
    const entry = { id: instance.type, ...(!['flag', 'builtin'].includes(source.layer) && { instance: instance.name, source }) };
    const engine = providers.open('runtime');
    if (!engine) {
      prerequisites.push({ ...entry, status: 'missing', code: 'ENGINE_SOCKET_REQUIRED' });
    } else {
      try {
        await engine.identify();
        const missing = missingCapabilities(plan, engine);
        prerequisites.push(missing.length
          ? { ...entry, status: 'missing', code: 'PROVIDER_CAPABILITY', missing }
          : { ...entry, status: 'ready' });
      } catch (error) {
        if (!(error instanceof RunError)) throw error;
        const code: unknown = error.code;
        if (typeof code !== "string") throw error;
        prerequisites.push({ ...entry, status: 'missing', code, message: error.message });
      } finally {
        engine.close?.();
      }
    }
  }
  return { version: 1, tree: plan.inventory.tree, profile: plan.profile, prerequisites };
}
