import type { DataObject } from '../compose/yaml.ts';
import type { Machine, SpiSettings } from '../wiring/contracts.ts';
import type { Transport } from './registration.ts';
import type { availableTargets } from './roles.ts';
import type { Cardinality, FailMode } from '../../vendor/harness-spi/types.mts';

export interface EffectiveSettings extends Required<SpiSettings> {
  readonly spiHome: string;
  readonly messaging: { readonly enabled: boolean; readonly recipient: string };
}
export interface Scope {
  readonly root?: string | undefined;
  readonly machine?: Machine | undefined;
  readonly signal?: AbortSignal | undefined;
}
export interface Discovery {
  readonly ok: boolean;
  readonly provider: string | null;
  readonly tier: string;
  readonly transport?: Transport | null;
  readonly detectedIds: string[];
  readonly harnesses: Readonly<Record<string, DataObject>>;
  readonly catalogDefinitions: readonly DataObject[];
}
export type Selection = NonNullable<ReturnType<typeof availableTargets>> & (
  | { readonly ok: false; readonly provider: string | null }
  | { readonly ok: true; readonly provider: string; readonly binding: string }
);
export interface Invocation extends Scope {
  readonly target: string;
  readonly prompt: string;
  readonly timeoutMs?: number;
  readonly binding?: string;
}
export interface Reply {
  readonly text: string;
  readonly stopReason: 'end_turn';
  readonly refused: readonly string[];
  readonly provider: string;
}
export interface Sanitize extends Scope { readonly channel?: string; readonly scrubInventoryEnv?: boolean }
export interface SecretRequest extends Scope { readonly namespace?: string | null }
export interface CommandPolicy extends Scope {
  readonly executable: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly step: string;
}
export interface NetworkPolicy extends Scope {
  readonly url: string;
  readonly method?: string;
  readonly step: string;
}
export interface Voice { readonly provider: string; readonly directives: string }
interface Check { readonly status: string; readonly id: string }
type Transition = { readonly run: string; readonly generation?: string | number } & (
  | { readonly type: 'status'; readonly to: string }
  | { readonly type: 'check'; readonly checks: readonly Check[] }
);
export interface Notification extends Scope { readonly event: Transition }
export interface Delivery { readonly sent: boolean; readonly provider?: string }
export interface StatusQuery { readonly tree?: string | undefined; readonly machine?: Machine | undefined }
export interface ContractStatus {
  readonly contract: string;
  readonly role: 'provider' | 'consumer';
  readonly cardinality: Cardinality;
  readonly failMode: FailMode;
  readonly enabled: boolean;
  readonly provider?: string | null;
  readonly providers?: readonly string[];
  readonly tier?: string;
  readonly coverage?: Readonly<Record<'evaluate-network' | 'evaluate-command', readonly string[]>>;
}
export interface Status {
  readonly version: number;
  readonly spiHome: string;
  readonly detectedHarnesses: readonly string[];
  readonly contracts: readonly ContractStatus[];
}
