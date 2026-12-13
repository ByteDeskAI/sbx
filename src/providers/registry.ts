import { DiscoveryError, type SourceLocation } from '../errors.ts';

const typeName = /^[a-z][a-z0-9-]{0,31}$/;

export interface Provider { readonly type: string }
export type Method<P> = { [K in keyof P]-?: P[K] extends (...args: never[]) => unknown ? K : never }[keyof P] & string;

export interface Catalog<P extends Provider> {
  readonly port: string;
  get(type: string, location?: SourceLocation): Readonly<P>;
  has(type: string): boolean;
  types(): string[];
}

export interface Registry<P extends Provider> extends Catalog<P> {
  register(provider: P): Readonly<P>;
  snapshot(overrides?: readonly P[]): Catalog<P>;
}

function catalog<P extends Provider>(port: string, providers: ReadonlyMap<string, Readonly<P>>): Catalog<P> {
  function types(): string[] { return [...providers.keys()].sort(); }
  return Object.freeze({
    port,
    types,
    has: (type: string): boolean => providers.has(type),
    get(type: string, location?: SourceLocation): Readonly<P> {
      const provider = providers.get(type);
      if (!provider) {
        throw new DiscoveryError('PROVIDER_UNKNOWN',
          `No ${port} provider is named "${type}". Known: ${types().join(', ') || 'none'}.`, location);
      }
      return provider;
    },
  });
}

// Registration happens during composition. An operation sees a fixed set of strategies.
export function createRegistry<P extends Provider>(port: string, methods: readonly Method<P>[]): Registry<P> {
  const providers = new Map<string, Readonly<P>>();
  const required = [...methods];
  function checked(provider: P): Readonly<P> {
    if (!provider || typeof provider.type !== 'string' || !typeName.test(provider.type)) {
      throw new DiscoveryError('PROVIDER_INVALID', `A ${port} provider needs a lowercase type name.`);
    }
    const copy = Object.freeze({ ...provider });
    const missing = required.filter(name => typeof copy[name] !== 'function');
    if (missing.length) {
      throw new DiscoveryError('PROVIDER_INVALID', `The ${port} provider "${copy.type}" lacks ${missing.join(', ')}.`);
    }
    return copy;
  }
  function insert(map: Map<string, Readonly<P>>, provider: P): Readonly<P> {
    const copy = checked(provider);
    if (map.has(copy.type)) {
      throw new DiscoveryError('PROVIDER_CONFLICT', `A ${port} provider named "${copy.type}" is already registered.`);
    }
    map.set(copy.type, copy);
    return copy;
  }
  return Object.freeze({
    ...catalog(port, providers),
    register: (provider: P): Readonly<P> => insert(providers, provider),
    snapshot(overrides: readonly P[] = []): Catalog<P> {
      const scoped = new Map<string, Readonly<P>>();
      for (const provider of overrides) insert(scoped, provider);
      return catalog(port, new Map([...providers, ...scoped]));
    },
  });
}
