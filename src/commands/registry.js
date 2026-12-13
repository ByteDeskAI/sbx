import { DiscoveryError } from '../errors.ts';
import { createRegistry } from '../providers/registry.js';

// A command is a provider whose type is its name. Help lists commands in registration order, so
// the registry remembers that order as well as the lookup by name.
export function createCommandRegistry() {
  const registry = createRegistry('command', ['execute']);
  const order = [];
  return {
    ...registry,
    register(command) {
      if (!Array.isArray(command?.usage) || typeof command.options !== 'object' || command.options === null) {
        throw new DiscoveryError('PROVIDER_INVALID', 'A command needs usage lines and an options table.');
      }
      order.push(registry.register(command));
      return order.at(-1);
    },
    list: () => [...order],
  };
}
