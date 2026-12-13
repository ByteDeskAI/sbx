import { compilePlan } from '../plan/compiler.js';
import { RunError } from './errors.js';
import { missingCapabilities } from './providers.js';
import { engineFlags, resolveProviders } from '../wiring/index.js';

export async function doctor(options) {
  const plan = await compilePlan(options);
  const prerequisites = [{
    id: 'node', version: process.version, required: '24.x',
    ...(process.versions.node.startsWith('24.') ? { status: 'ready' } : { status: 'missing', code: 'NODE_UNSUPPORTED' }),
  }];
  const usesNative = plan.capabilities.native.length || plan.checks.some(({ argv }) => argv) ||
    plan.instance.listeners.some(({ tls }) => tls.provider) ||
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
        prerequisites.push({ ...entry, status: 'missing', code: error.code, message: error.message });
      } finally {
        engine.close?.();
      }
    }
  }
  return { version: 1, tree: plan.inventory.tree, profile: plan.profile, prerequisites };
}
