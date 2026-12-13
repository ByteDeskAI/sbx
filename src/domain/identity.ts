declare const identity: unique symbol;
export type IdentityKind = 'store' | 'run' | 'generation' | 'volume' | 'resource';
export type Identity<K extends IdentityKind> = string & { readonly [identity]: K };
export type RunId = Identity<'run'>;
export type VolumeId = Identity<'volume'>;

export interface Decoder<T> {
  accepts(value: unknown): value is T;
}

export const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function identityDecoder<K extends IdentityKind>(): Decoder<Identity<K>> {
  return {
    accepts(value: unknown): value is Identity<K> {
      return typeof value === 'string' && uuidPattern.test(value);
    },
  };
}

export const runId: Decoder<RunId> = identityDecoder<'run'>();
export const volumeId: Decoder<VolumeId> = identityDecoder<'volume'>();
