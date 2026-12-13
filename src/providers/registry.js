import { DiscoveryError } from '../errors.ts';

const typeName = /^[a-z][a-z0-9-]{0,31}$/;

// One registry per extension point. A provider is a plain object with a `type` and the methods
// its port names. The core looks providers up by type and never imports a tool-specific module.
export function createRegistry(port, methods) {
  const providers = new Map();
  return {
    port,
    register(provider) {
      if (!provider || !typeName.test(provider.type ?? '')) {
        throw new DiscoveryError('PROVIDER_INVALID', `A ${port} provider needs a lowercase type name.`);
      }
      const missing = methods.filter((name) => typeof provider[name] !== 'function');
      if (missing.length) {
        throw new DiscoveryError('PROVIDER_INVALID', `The ${port} provider "${provider.type}" lacks ${missing.join(', ')}.`);
      }
      if (providers.has(provider.type)) {
        throw new DiscoveryError('PROVIDER_CONFLICT', `A ${port} provider named "${provider.type}" is already registered.`);
      }
      providers.set(provider.type, Object.freeze({ ...provider }));
      return providers.get(provider.type);
    },
    get(type, location) {
      const provider = providers.get(type);
      if (!provider) {
        throw new DiscoveryError('PROVIDER_UNKNOWN',
          `No ${port} provider is named "${type}". Known: ${[...providers.keys()].sort().join(', ') || 'none'}.`, location);
      }
      return provider;
    },
    has: (type) => providers.has(type),
    types: () => [...providers.keys()].sort(),
  };
}
