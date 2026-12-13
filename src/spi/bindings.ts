import type { GeneratedSpiContractRegistry as Registry } from '../../vendor/harness-spi/generated-contracts.mts';
import type { FailMode } from '../../vendor/harness-spi/types.mts';

type Setting = 'discovery' | 'invocation' | 'secrets' | 'messaging' | 'voiceProfile' | 'dlp' | 'policyGuard';
type Contract = keyof Registry;
type Operation<C extends Contract> = keyof Registry[C]['operations'] & string;
export type ContractOperation<C extends Contract, O extends Operation<C>> = Registry[C]['operations'][O];

export interface BindingSpec<C extends Contract> {
  readonly contract: C;
  readonly setting: Setting;
  readonly cardinality: Registry[C]['cardinality'];
  readonly contractRange: C extends `${string}@1` ? '^1.0.0' : '^0.1.0';
  readonly requiredFeatures: readonly Operation<C>[];
  readonly failMode: FailMode;
}

function binding<C extends Contract>(spec: BindingSpec<C>): BindingSpec<C> {
  Object.freeze(spec.requiredFeatures);
  return Object.freeze(spec);
}

export const consumers = Object.freeze({
  discovery: binding({ contract: 'harness-discovery@1', setting: 'discovery', cardinality: 'singleton',
    contractRange: '^1.0.0', requiredFeatures: ['detect'], failMode: 'fail-open' }),
  invocation: binding({ contract: 'agent-invocation@0.1', setting: 'invocation', cardinality: 'singleton',
    contractRange: '^0.1.0', requiredFeatures: ['list-targets', 'invoke-turn'], failMode: 'fail-open' }),
  secrets: binding({ contract: 'secret-provider@0.1', setting: 'secrets', cardinality: 'singleton',
    contractRange: '^0.1.0', requiredFeatures: ['resolve-env'], failMode: 'fail-closed' }),
  messaging: binding({ contract: 'agent-messaging@1', setting: 'messaging', cardinality: 'singleton',
    contractRange: '^1.0.0', requiredFeatures: ['send'], failMode: 'fail-open' }),
  voice: binding({ contract: 'voice-profile@0.1', setting: 'voiceProfile', cardinality: 'singleton',
    contractRange: '^0.1.0', requiredFeatures: ['render-directives'], failMode: 'fail-open' }),
  catalog: binding({ contract: 'harness-catalog@1', setting: 'discovery', cardinality: 'collection',
    contractRange: '^1.0.0', requiredFeatures: ['list-definitions'], failMode: 'fail-open' }),
  dlp: binding({ contract: 'dlp-sanitizer@0.1', setting: 'dlp', cardinality: 'pipeline',
    contractRange: '^0.1.0', requiredFeatures: ['scan-payload', 'redact-payload'], failMode: 'fail-closed' }),
  command: binding({ contract: 'policy-guard@1', setting: 'policyGuard', cardinality: 'pipeline',
    contractRange: '^1.0.0', requiredFeatures: ['evaluate-command'], failMode: 'fail-closed' }),
});

export const network = binding({ ...consumers.command, requiredFeatures: ['evaluate-network'] });
