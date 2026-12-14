import type { SourceLocation } from '../errors.ts';

export interface Machine {
  readonly configHome?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly spiHome?: string;
}
export interface SettingsRequest extends Machine {
  readonly root?: string;
  readonly shared?: boolean;
}
export interface ProviderInstance {
  readonly type: string;
  readonly [key: string]: string | boolean | number;
}
type Table<T> = Readonly<Record<string, T>>;
type Bindings = Table<string | { readonly type: string }>;
interface AgentSettings {
  readonly type: string;
  readonly command?: readonly string[];
  readonly allow?: readonly string[];
}
export interface Harness extends AgentSettings { readonly target?: string }
export interface SpiSettings {
  readonly discovery?: boolean;
  readonly invocation?: boolean;
  readonly dlp?: boolean;
  readonly secrets?: boolean;
  readonly policyGuard?: boolean;
  readonly voiceProfile?: string | boolean;
  readonly messaging?: { readonly enabled?: boolean; readonly recipient?: string };
}
export interface SettingsData {
  readonly apiVersion: 'sbx.config/v1alpha1';
  readonly providers?: Table<ProviderInstance>;
  readonly defaults?: Table<string>;
  readonly bindings?: Bindings;
  readonly profiles?: Table<{ readonly bindings?: Bindings }>;
  readonly tools?: Table<{ readonly path: string }>;
  readonly ai?: {
    readonly default?: string;
    readonly agent?: AgentSettings;
    readonly harnesses?: Table<Harness>;
  };
  readonly spi?: SpiSettings;
  readonly supports?: Table<readonly string[]>;
}
export type Layer = 'global' | 'private' | 'shared';
export type Locate = (...keys: string[]) => SourceLocation;
export interface SettingsLayer {
  readonly layer: Layer;
  readonly file: string;
  readonly data: SettingsData;
  readonly at: Locate;
}
export type Settings = Readonly<Record<Layer, SettingsLayer | null>> & {
  readonly paths: { readonly global: string; readonly private: string | null; readonly shared: string | null };
};
