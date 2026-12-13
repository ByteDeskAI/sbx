export type SpiVersion = '0.1' | '0.2';
export type TransportKind = 'static' | 'state' | 'exec' | 'ipc' | 'hybrid';
export type RuntimeTransportKind = TransportKind | 'injected' | 'builtin' | (string & {});
export type Cardinality = 'singleton' | 'collection' | 'pipeline';
export type FailMode = 'fail-open' | 'fail-closed';
export type PipelinePolicy = 'fail-fast-deny' | 'parallel-fail-fast-deny' | 'transform-chain' | 'dlp-redact-chain' | 'first-match' | (string & {});
export type CatalogMode = 'http-with-cache' | 'http-only' | 'local-only';
export type NamespaceTier = 'core' | 'org' | 'domain' | 'local';
export type ResolutionTier = 'injected' | 'env' | 'workspace' | 'user-binding' | 'auto-priority' | 'fallback';
export type SpiErrorCode = 'INVALID_REQUEST' | 'INVALID_PARAMS' | 'UNSUPPORTED_OP' | 'SESSION_MISMATCH' | 'TIMEOUT' | 'UNAVAILABLE' | 'PERMISSION_DENIED' | 'SCHEMA_MISMATCH' | 'INTERNAL';
export interface SpiError {
    readonly code: SpiErrorCode;
    readonly message: string;
    readonly retryable?: boolean;
    readonly detail?: unknown;
}
export interface SpiAnyOperationDef {
    readonly params: unknown;
    readonly result: unknown;
}
export interface SpiOperationDef<TParams = Record<string, unknown>, TResult = unknown> extends SpiAnyOperationDef {
    readonly params: TParams;
    readonly result: TResult;
}
export interface SpiContractDef<TId extends string = string, TCardinality extends Cardinality = Cardinality, TOps extends Record<string, SpiAnyOperationDef> = Record<string, SpiAnyOperationDef>, TEvents extends Record<string, unknown> = Record<string, unknown>> {
    readonly id: TId;
    readonly cardinality: TCardinality;
    readonly operations: TOps;
    readonly events: TEvents;
}
import type { AgentFanoutEntry, AgentFanoutResult, AgentInvocationV01, AgentInvocationV01ErrorCode, AgentInvocationV01FanoutParams, AgentInvocationV01InvokeTurnParams, AgentInvocationV01ListSessionsParams, AgentInvocationV01ListTargetsParams, AgentInvokeTurnResult, AgentListSessionsResult, AgentListTargetsResult, AgentMessage, AgentMessagingAckParams, AgentMessagingAckResult, AgentMessagingPeer, AgentMessagingPeerStatus, AgentMessagingPeersParams, AgentMessagingPeersResult, AgentMessagingRoom, AgentMessagingRoomsParams, AgentMessagingRoomsResult, AgentMessagingV1, AgentMessagingV1AskParams, AgentMessagingV1AskResult, AgentMessagingV1ErrorCode, AgentMessagingV1InboxParams, AgentMessagingV1InboxResult, AgentMessagingV1MessageReceivedEvent, AgentMessagingV1OutstandingResult, AgentMessagingV1ReplyParams, AgentMessagingV1ReplyResult, AgentMessagingV1SendParams, AgentMessagingV1SendResult, AgentMessagingV1StatusResult, AgentMessagingWebhookVerifyParams, AgentMessagingWebhookVerifyResult, AgentSessionStatus, AgentSessionSummary, AgentTargetInfo, AgentTargetStatus, ContextItem, ContextProviderV1, ContextProviderV1ErrorCode, DlpDecision, DlpFinding, DlpRedactResult, DlpSanitizerV01, DlpSanitizerV01ErrorCode, DlpSanitizerV01RedactPayloadParams, DlpSanitizerV01ScanPayloadParams, DlpScanResult, DlpSeverity, GeneratedSpiContractRegistry, HarnessCatalogV1, HarnessCatalogV1ErrorCode, HarnessDefinition, HarnessDiscoveryV1, HarnessDiscoveryV1ErrorCode, HarnessInfo, PluginAuditFinding, PluginAuditResult, PluginBumpVersionResult, PluginConfigureDeployResult, PluginFindingSeverity, PluginLifecycleV01, PluginLifecycleV01AuditParams, PluginLifecycleV01BumpVersionParams, PluginLifecycleV01ConfigureDeployParams, PluginLifecycleV01ErrorCode, PluginLifecycleV01ScaffoldParams, PluginLifecycleV01ValidateDeployParams, PluginLifecycleV01VendorParams, PluginScaffoldResult, PluginValidateDeployResult, PluginVendorResult, PolicyDecision, PolicyGuardV1, PolicyGuardV1ErrorCode, PolicyVerdict, RulebookEffectiveRulesResult, RulebookEngineV01, RulebookEngineV01ErrorCode, RulebookEngineV01EffectiveRulesParams, RulebookEngineV01ExplainParams, RulebookEngineV01StatusParams, RulebookEngineV01SubscribeParams, RulebookEngineV01SyncParams, RulebookExplainResult, RulebookRuleSeverity, RulebookRuleSummary, RulebookStatusResult, RulebookSubscribeResult, RulebookSyncResult, SecretBackendHealth, SecretHealthResult, SecretListNamesResult, SecretProviderV01, SecretProviderV01ErrorCode, SecretProviderV01HealthParams, SecretProviderV01ListNamesParams, SecretProviderV01ProvisionParams, SecretProviderV01ResolveEnvParams, SecretProvisionResult, SecretResolveEnvResult, VoiceAuditMetrics, VoiceAuditResult, VoiceAuditSeverity, VoiceAuditViolation, VoiceDirectivesResult, VoiceJargonPolicy, VoicePace, VoiceProfileSpec, VoiceProfileV01, VoiceProfileV01ErrorCode, VoiceTextMetrics, VoiceTransformResult } from './generated-contracts.mts';
export type { AgentFanoutEntry, AgentFanoutResult, AgentInvocationV01, AgentInvocationV01ErrorCode, AgentInvocationV01FanoutParams, AgentInvocationV01InvokeTurnParams, AgentInvocationV01ListSessionsParams, AgentInvocationV01ListTargetsParams, AgentInvokeTurnResult, AgentListSessionsResult, AgentListTargetsResult, AgentMessage, AgentMessagingAckParams, AgentMessagingAckResult, AgentMessagingPeer, AgentMessagingPeerStatus, AgentMessagingPeersParams, AgentMessagingPeersResult, AgentMessagingRoom, AgentMessagingRoomsParams, AgentMessagingRoomsResult, AgentMessagingV1, AgentMessagingV1AskParams, AgentMessagingV1AskResult, AgentMessagingV1ErrorCode, AgentMessagingV1InboxParams, AgentMessagingV1InboxResult, AgentMessagingV1MessageReceivedEvent, AgentMessagingV1OutstandingResult, AgentMessagingV1ReplyParams, AgentMessagingV1ReplyResult, AgentMessagingV1SendParams, AgentMessagingV1SendResult, AgentMessagingV1StatusResult, AgentMessagingWebhookVerifyParams, AgentMessagingWebhookVerifyResult, AgentSessionStatus, AgentSessionSummary, AgentTargetInfo, AgentTargetStatus, ContextItem, ContextProviderV1, ContextProviderV1ErrorCode, DlpDecision, DlpFinding, DlpRedactResult, DlpSanitizerV01, DlpSanitizerV01ErrorCode, DlpSanitizerV01RedactPayloadParams, DlpSanitizerV01ScanPayloadParams, DlpScanResult, DlpSeverity, GeneratedSpiContractRegistry, HarnessCatalogV1, HarnessCatalogV1ErrorCode, HarnessDefinition, HarnessDiscoveryV1, HarnessDiscoveryV1ErrorCode, HarnessInfo, PluginAuditFinding, PluginAuditResult, PluginBumpVersionResult, PluginConfigureDeployResult, PluginFindingSeverity, PluginLifecycleV01, PluginLifecycleV01AuditParams, PluginLifecycleV01BumpVersionParams, PluginLifecycleV01ConfigureDeployParams, PluginLifecycleV01ErrorCode, PluginLifecycleV01ScaffoldParams, PluginLifecycleV01ValidateDeployParams, PluginLifecycleV01VendorParams, PluginScaffoldResult, PluginValidateDeployResult, PluginVendorResult, PolicyDecision, PolicyGuardV1, PolicyGuardV1ErrorCode, PolicyVerdict, RulebookEffectiveRulesResult, RulebookEngineV01, RulebookEngineV01ErrorCode, RulebookEngineV01EffectiveRulesParams, RulebookEngineV01ExplainParams, RulebookEngineV01StatusParams, RulebookEngineV01SubscribeParams, RulebookEngineV01SyncParams, RulebookExplainResult, RulebookRuleSeverity, RulebookRuleSummary, RulebookStatusResult, RulebookSubscribeResult, RulebookSyncResult, SecretBackendHealth, SecretHealthResult, SecretListNamesResult, SecretProviderV01, SecretProviderV01ErrorCode, SecretProviderV01HealthParams, SecretProviderV01ListNamesParams, SecretProviderV01ProvisionParams, SecretProviderV01ResolveEnvParams, SecretProvisionResult, SecretResolveEnvResult, VoiceAuditMetrics, VoiceAuditResult, VoiceAuditSeverity, VoiceAuditViolation, VoiceDirectivesResult, VoiceJargonPolicy, VoicePace, VoiceProfileSpec, VoiceProfileV01, VoiceProfileV01ErrorCode, VoiceTextMetrics, VoiceTransformResult, };
export interface SpiContractRegistry extends GeneratedSpiContractRegistry {
}
export type ContractRegistryMap<T = SpiContractRegistry> = {
    [K in keyof T]: SpiContractDef;
};
export type ContractIdOf<TRegistry extends ContractRegistryMap<TRegistry>> = Extract<keyof TRegistry, string>;
export type OperationNameOf<TRegistry extends ContractRegistryMap<TRegistry>, TContract extends ContractIdOf<TRegistry>> = Extract<keyof TRegistry[TContract]['operations'], string>;
export type OperationParamsOf<TRegistry extends ContractRegistryMap<TRegistry>, TContract extends ContractIdOf<TRegistry>, TOp extends OperationNameOf<TRegistry, TContract>> = TRegistry[TContract]['operations'][TOp]['params'];
export type OperationResultOf<TRegistry extends ContractRegistryMap<TRegistry>, TContract extends ContractIdOf<TRegistry>, TOp extends OperationNameOf<TRegistry, TContract>> = TRegistry[TContract]['operations'][TOp]['result'];
export type EventTypeOf<TRegistry extends ContractRegistryMap<TRegistry>, TContract extends ContractIdOf<TRegistry>> = Extract<keyof TRegistry[TContract]['events'], string>;
export type EventDataOf<TRegistry extends ContractRegistryMap<TRegistry>, TContract extends ContractIdOf<TRegistry>, TType extends EventTypeOf<TRegistry, TContract>> = TRegistry[TContract]['events'][TType];
export interface StateTransportConfig {
    readonly registryFile?: string;
    readonly workspacesDir?: string;
    readonly harnessesDir?: string;
    readonly maxStalenessMs?: number;
    readonly [key: string]: unknown;
}
export interface ExecTransportConfig {
    readonly command: string;
    readonly args?: readonly string[];
    readonly timeoutMs?: number;
    readonly env?: Record<string, string>;
    readonly pool?: boolean;
    readonly keepAliveMs?: number;
}
export type IpcProtocol = 'unix' | 'pipe' | 'http' | 'https' | 'mcp-bridge';
export interface IpcTransportConfig {
    readonly protocol: IpcProtocol;
    /** Require a session-scoped Unix socket and per-request proof. */
    readonly sessionBound?: boolean;
    readonly socketPath?: string;
    readonly pipeName?: string;
    readonly endpoint?: string;
    readonly tokenFile?: string;
    readonly tokenEnv?: string;
    readonly allowRemoteHttps?: boolean;
    readonly command?: string;
    readonly args?: readonly string[];
    readonly env?: Record<string, string>;
    readonly opToolMap?: Record<string, string>;
    readonly timeoutMs?: number;
}
export interface ProviderHealthConfig {
    readonly mode?: 'file-exists' | 'socket-exists' | string;
    readonly path?: string;
}
export interface ProviderDescriptor {
    readonly spiVersion?: SpiVersion;
    readonly contract: string;
    readonly contractVersion?: string;
    readonly contractUri?: string;
    readonly id: string;
    readonly name?: string;
    readonly version?: string;
    readonly enabled?: boolean;
    readonly priority?: number;
    readonly stage?: string;
    readonly features?: readonly string[];
    readonly transport: TransportKind | (string & {});
    readonly static?: Record<string, unknown>;
    readonly state?: StateTransportConfig;
    readonly exec?: ExecTransportConfig;
    readonly ipc?: IpcTransportConfig;
    readonly transports?: {
        readonly static?: Record<string, unknown>;
        readonly state?: StateTransportConfig;
        readonly exec?: ExecTransportConfig;
        readonly ipc?: IpcTransportConfig;
        readonly [customKind: string]: unknown;
    };
    readonly opRouting?: Record<string, readonly string[]>;
    readonly health?: ProviderHealthConfig;
    readonly metadata?: Record<string, unknown>;
}
export interface PermissionCheckResult {
    readonly ok: boolean;
    readonly mode?: number;
    readonly reason?: string;
}
export interface HealthCheckResult {
    readonly ok: boolean;
    readonly status: 'healthy' | 'stale' | 'invalid';
    readonly reason?: string;
    readonly degradedTransports?: readonly string[];
}
export interface ProviderEntry {
    readonly contract: string;
    readonly id: string;
    readonly file: string;
    readonly descriptor: ProviderDescriptor;
    readonly permissions: PermissionCheckResult;
    readonly health: HealthCheckResult;
}
export interface InjectedProvider<TContract extends SpiContractDef = SpiContractDef> {
    readonly id?: string;
    readonly contractVersion?: string;
    readonly features?: readonly string[];
    readonly priority?: number;
    readonly stage?: string;
    invoke<TOp extends Extract<keyof TContract['operations'], string>>(op: TOp, params: TContract['operations'][TOp]['params']): Promise<TContract['operations'][TOp]['result']> | TContract['operations'][TOp]['result'];
}
export interface DynamicInjectedProvider {
    readonly id?: string;
    readonly contractVersion?: string;
    readonly features?: readonly string[];
    readonly priority?: number;
    readonly stage?: string;
    invoke(op: string, params: Record<string, unknown>): Promise<unknown> | unknown;
}
export type InjectedProviderEntry<TContract extends SpiContractDef = SpiContractDef> = InjectedProvider<TContract> | readonly InjectedProvider<TContract>[];
export type DynamicInjectedProviderEntry = DynamicInjectedProvider | readonly DynamicInjectedProvider[];
export type AnyInjectedProviderValue = DynamicInjectedProvider | InjectedProvider<SpiContractDef>;
export type AnyInjectedProviderEntry = DynamicInjectedProviderEntry | InjectedProviderEntry<SpiContractDef>;
export type InjectedProvidersMap<TRegistry extends ContractRegistryMap<TRegistry> = SpiContractRegistry> = {
    [K in keyof TRegistry]?: InjectedProviderEntry<TRegistry[K]>;
} & {
    [customContract: string]: DynamicInjectedProviderEntry | InjectedProviderEntry<TRegistry[keyof TRegistry]> | undefined;
};
export interface WireRequestContext {
    /** HMAC proof, never the session key. */
    readonly sessionBinding?: string;
    readonly caller?: string;
    readonly workspace?: string | null;
    readonly traceId?: string;
    readonly deadlineMs?: number;
    readonly contractRange?: string | null;
}
export interface WireRequestEnvelope<TParams = Record<string, unknown>> {
    readonly spi: SpiVersion;
    readonly id: string;
    readonly contract: string;
    readonly contractVersion?: string;
    readonly op: string;
    readonly params: TParams;
    readonly context?: WireRequestContext;
}
export interface WireResponseEnvelope<TResult = unknown> {
    readonly spi: SpiVersion;
    readonly id: string;
    readonly ok: boolean;
    readonly provider: string;
    readonly result?: TResult;
    readonly error?: SpiError;
    readonly meta?: Record<string, unknown>;
}
export interface SpiEventEnvelope<TData = Record<string, unknown>> {
    readonly spi: SpiVersion;
    readonly id: string;
    readonly contract: string;
    readonly contractVersion?: string;
    readonly type: string;
    readonly source: string;
    readonly time: string;
    readonly subject: string | null;
    readonly correlationId: string | null;
    readonly data: TData;
}
export interface EventSubscription {
    readonly spiVersion: SpiVersion;
    readonly id: string;
    readonly contract: string;
    readonly enabled: boolean;
    readonly description?: string;
    readonly events: readonly string[];
    readonly filter: {
        readonly scopes?: readonly string[];
        readonly harnesses?: readonly string[];
        readonly [key: string]: unknown;
    };
    readonly delivery: {
        readonly transport: 'exec' | string;
        readonly command: string;
        readonly args?: readonly string[];
        readonly timeoutMs?: number;
    };
    readonly debounceMs: number;
    readonly cooldownMs: number;
    readonly registeredAt: string;
}
export interface EchoSuppression {
    readonly spiVersion: SpiVersion;
    readonly contract: string;
    readonly owner: string;
    readonly createdAt: number;
    readonly expiresAt: number;
    readonly eventTypes: readonly string[];
    readonly subjects: readonly string[];
}
export interface UserContractBinding {
    mode?: Cardinality;
    provider?: string;
    contractRange?: string;
    order?: string[];
    disabled?: string[];
    failMode?: FailMode;
}
export interface UserBindingsFile {
    spiVersion: SpiVersion;
    contracts: Record<string, UserContractBinding>;
    updatedAt?: string;
}
export interface WorkspaceContractBinding {
    preferred?: string[];
    provider?: string;
    contractRange?: string;
    order?: string[];
    disabled?: string[];
    require?: string[];
    allowFallback?: boolean;
}
export interface WorkspaceBindingsFile {
    spiVersion: SpiVersion;
    bindings: Record<string, WorkspaceContractBinding>;
    recommendedProviders?: Array<{
        contract: string;
        contractRange?: string;
        id: string;
        installHint?: string;
    }>;
}
export interface ConfiguredCatalogEntry {
    readonly id: string;
    readonly source: string;
    readonly priority?: number;
    readonly enabled?: boolean;
    readonly domains?: readonly string[];
    readonly scopes?: readonly string[];
    readonly authTokenEnv?: string | null;
    readonly verifyIntegrity?: boolean;
    readonly cacheTtlSeconds?: number;
}
export type CatalogConfigEntry = ConfiguredCatalogEntry;
export interface SpiConfig {
    readonly spiVersion: SpiVersion;
    readonly catalogMode: CatalogMode;
    readonly catalogs: ConfiguredCatalogEntry[];
    readonly domainResolvers?: Record<string, string | {
        source: string;
        authTokenEnv?: string;
        verifyIntegrity?: boolean;
    }>;
    readonly timeouts: {
        readonly stateMs: number;
        readonly ipcMs: number;
        readonly execMs: number;
    };
    readonly updatedAt?: string;
    readonly [key: string]: unknown;
}
export interface ResolutionCandidateTrace {
    readonly id: string;
    readonly status: 'selected' | 'eligible' | 'skipped' | 'directive';
    readonly tier?: ResolutionTier;
    readonly reason?: string;
    readonly detail?: string;
    readonly contractVersion?: string;
    readonly priority?: number;
    readonly stage?: string;
    readonly transport?: string;
    readonly features?: readonly string[];
}
export interface ExplainWinner {
    readonly id: string;
    readonly contractVersion: string | null;
    readonly transport: string;
    readonly features: readonly string[];
    readonly priority: number;
    readonly stage: string;
}
export type LockfileEnforcementMode = 'off' | 'warn' | 'strict';
export interface LockfileViolation {
    readonly contract: string;
    readonly providerId?: string;
    readonly reason: 'missing-lockfile' | 'invalid-lockfile' | 'unlocked-contract' | 'lockfile-version-mismatch' | 'lockfile-provider-version-mismatch' | 'lockfile-entrypoint-missing' | 'lockfile-entrypoint-mismatch';
    readonly detail: string;
}
export interface ExplainReport {
    readonly ok: true;
    readonly contract: string;
    readonly contractRange: string | null;
    readonly cardinality: Cardinality;
    readonly spiHome: string;
    readonly workspaceRoot: string | null;
    readonly winningTier: ResolutionTier;
    readonly directive: string;
    readonly winners: ExplainWinner[];
    readonly candidates: ResolutionCandidateTrace[];
    readonly lockfileMode?: LockfileEnforcementMode;
    readonly lockfileWarnings?: readonly LockfileViolation[];
}
export interface TransportInvokeResult<TResult = unknown> {
    /** Only transport-confirmed non-dispatch permits another attempt at a write. */
    readonly notDispatched?: boolean;
    readonly ok: boolean;
    readonly transport?: RuntimeTransportKind;
    readonly result?: TResult;
    readonly error?: SpiError;
    readonly meta?: Record<string, unknown>;
}
export interface ProviderInvokeOutcome<TResult = unknown> extends TransportInvokeResult<TResult> {
    readonly provider: string;
}
export interface SingletonInvocationResult<TResult = unknown> {
    readonly ok: boolean;
    readonly disabled?: boolean;
    readonly provider: string | null;
    readonly contractVersion?: string | null;
    readonly tier: ResolutionTier;
    readonly transport?: RuntimeTransportKind;
    readonly features?: readonly string[];
    readonly degradedFrom?: string;
    readonly warning?: string;
    readonly result?: TResult;
    readonly error?: SpiError;
    readonly meta?: Record<string, unknown>;
}
export interface CollectionInvocationItem<TResult = unknown> {
    readonly provider: string;
    readonly transport: RuntimeTransportKind;
    readonly ok: boolean;
    readonly result?: TResult;
    readonly error?: SpiError;
    readonly meta?: Record<string, unknown>;
}
export interface CollectionInvocationResult<TResult = unknown> {
    readonly ok: boolean;
    readonly contract: string;
    readonly disabled?: boolean;
    readonly tier: ResolutionTier;
    readonly results: CollectionInvocationItem<TResult>[];
    readonly errors: CollectionInvocationItem<TResult>[];
}
export interface PipelineStageResult<TResult = unknown> {
    readonly provider: string;
    readonly ok: boolean;
    readonly transport?: RuntimeTransportKind;
    readonly decision?: PolicyDecision;
    readonly reason?: string;
    readonly result?: TResult;
    readonly error?: SpiError;
}
export interface PipelineInvocationResult<TResult = unknown> {
    readonly ok: boolean;
    readonly contract: string;
    readonly disabled?: boolean;
    readonly tier?: ResolutionTier;
    readonly shortCircuited?: boolean;
    readonly haltedBy?: string;
    readonly handled?: boolean;
    readonly provider?: string | null;
    readonly stages: PipelineStageResult<TResult>[];
    readonly verdict?: PolicyVerdict | TResult;
    readonly payload?: unknown;
    readonly annotations?: unknown[];
    readonly result?: TResult | null;
    readonly error?: SpiError;
}
export type JsonSchemaPrimitiveType = 'string' | 'number' | 'integer' | 'boolean' | 'null' | 'object' | 'array';
export type EnumKind = 'closed' | 'open';
export type ContractModelKind = 'struct' | 'closed-enum' | 'open-enum' | 'tagged-union' | 'alias';
export interface ContractJsonSchema {
    readonly $ref?: string;
    readonly $defs?: Record<string, ContractJsonSchema>;
    readonly title?: string;
    readonly description?: string;
    readonly type?: JsonSchemaPrimitiveType | readonly JsonSchemaPrimitiveType[];
    readonly enum?: readonly (string | number | boolean | null)[];
    readonly const?: string | number | boolean | null;
    readonly default?: unknown;
    readonly properties?: Record<string, ContractJsonSchema>;
    readonly required?: readonly string[];
    readonly items?: ContractJsonSchema;
    readonly maxItems?: number;
    readonly additionalProperties?: boolean | ContractJsonSchema;
    readonly oneOf?: readonly ContractJsonSchema[];
    readonly anyOf?: readonly ContractJsonSchema[];
    readonly discriminator?: {
        readonly propertyName: string;
        readonly mapping?: Record<string, string>;
    };
    readonly format?: string;
    readonly pattern?: string;
    readonly minimum?: number;
    readonly maximum?: number;
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly deprecated?: boolean;
    readonly 'x-enumKind'?: EnumKind;
    readonly 'x-enum-kind'?: EnumKind;
    readonly 'x-open-enum'?: boolean;
    readonly 'x-deprecation-message'?: string;
    readonly [key: string]: unknown;
}
export interface ContractModelDef extends ContractJsonSchema {
    readonly kind?: ContractModelKind;
    readonly enumKind?: EnumKind;
}
export interface ContractEventSpec {
    readonly type: string;
    readonly summary?: string;
    readonly payload?: ContractJsonSchema;
    readonly deprecated?: boolean;
}
export interface ContractErrorSpec {
    readonly code: string;
    readonly summary?: string;
    readonly retryable?: boolean;
    readonly detailSchema?: ContractJsonSchema;
}
export interface StateProjectionOperationMapping {
    readonly source?: 'registryFile' | 'workspacesDir' | 'harnessesDir' | 'static' | (string & {});
    readonly strategy?: 'merge-workspace' | 'project-map' | 'lookup-by-id' | 'direct' | (string & {});
    readonly keyParam?: string;
    readonly scopeParam?: string;
    readonly scopeValue?: string;
    readonly rootKey?: string;
    readonly mapField?: string;
    readonly extractField?: string;
    readonly resultField?: string;
    readonly mergeFields?: readonly string[];
    readonly expandTilde?: boolean;
}
export interface ContractStateProjection {
    readonly description?: string;
    readonly fields?: Record<string, string>;
    readonly operations?: Record<string, StateProjectionOperationMapping>;
}
export interface ContractOperationSpec {
    readonly required?: boolean;
    readonly feature?: string;
    readonly summary?: string;
    readonly pipelinePolicy?: PipelinePolicy;
    readonly deprecated?: boolean;
    readonly deprecationMessage?: string;
    readonly errors?: readonly string[];
    readonly inputSchema?: ContractJsonSchema;
    readonly outputSchema?: ContractJsonSchema;
}
export interface ContractSpecification {
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly spiVersion?: SpiVersion;
    readonly uri?: string;
    readonly status?: string;
    readonly namespace?: NamespaceTier;
    readonly owner?: string | null;
    readonly cardinality: Cardinality;
    readonly pipelinePolicy?: PipelinePolicy;
    readonly failMode: FailMode;
    readonly allowWorkspaceStatic?: boolean;
    readonly summary: string;
    readonly tags?: readonly string[];
    readonly synonyms?: readonly string[];
    readonly supportedTransports?: readonly string[];
    readonly features?: {
        readonly required?: readonly string[];
        readonly optional?: readonly string[];
    };
    readonly models?: Record<string, ContractModelDef>;
    readonly $defs?: Record<string, ContractModelDef>;
    readonly errors?: readonly ContractErrorSpec[];
    readonly operations: Record<string, ContractOperationSpec>;
    readonly stateProjection?: ContractStateProjection;
    readonly events?: readonly ContractEventSpec[];
    readonly aiHints?: Record<string, unknown>;
    readonly [key: string]: unknown;
}
export interface TckAssertion {
    readonly path: string;
    readonly exists?: boolean;
    readonly type?: 'array' | 'object' | 'boolean' | 'string' | 'number' | 'integer' | 'null';
    readonly enum?: readonly unknown[];
    readonly equals?: unknown;
    readonly pattern?: string;
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly minItems?: number;
    readonly maxItems?: number;
    readonly minimum?: number;
    readonly maximum?: number;
}
export interface TckFixture {
    readonly id: string;
    readonly title?: string;
    readonly op: string;
    readonly whenFeature?: string;
    readonly params: Record<string, unknown>;
    readonly expectOk?: boolean;
    readonly result?: unknown;
    readonly error?: SpiError;
    readonly tags?: readonly string[];
}
export interface TckNegativeCheckSpec {
    readonly id: string;
    readonly title: string;
    readonly op: string;
    readonly whenFeature?: string;
    readonly optional?: boolean;
    readonly params?: Record<string, unknown>;
    readonly expectErrorCode: SpiErrorCode | (string & {});
    readonly expectRetryable?: boolean;
}
export interface TckCompositionCheckSpec {
    readonly id: string;
    readonly title: string;
    readonly kind: 'pipeline-fail-fast-deny' | 'pipeline-fail-closed' | 'collection-isolation' | (string & {});
    readonly op: string;
    readonly params?: Record<string, unknown>;
}
export interface TckCheckSpec {
    readonly id: string;
    readonly title: string;
    readonly op: string;
    readonly whenFeature?: string;
    readonly optional?: boolean;
    readonly params?: Record<string, unknown>;
    readonly expectOk: boolean;
    readonly expectErrorCode?: SpiErrorCode | (string & {});
    readonly expectRetryable?: boolean;
    readonly assertions?: readonly TckAssertion[];
    readonly validateOutputSchema?: boolean;
    readonly repeat?: number;
    readonly maxDurationMs?: number;
}
export interface TckSuite {
    readonly spiVersion?: SpiVersion;
    readonly contract: string;
    readonly version?: string;
    readonly summary: string;
    readonly requiredFeatures?: readonly string[];
    readonly validateOutputSchema?: boolean;
    readonly fixtures?: readonly TckFixture[];
    readonly negative?: readonly TckNegativeCheckSpec[];
    readonly compositionChecks?: readonly TckCompositionCheckSpec[];
    readonly checks: readonly TckCheckSpec[];
}
export interface CapabilitiesProvidesEntry {
    readonly contract: string;
    readonly contractVersion?: string;
    readonly contractUri?: string;
    readonly id: string;
    readonly name?: string;
    readonly enabled?: boolean;
    readonly priority?: number;
    readonly stage?: string;
    readonly features?: readonly string[];
    readonly transports?: readonly string[];
    readonly transport?: TransportKind | (string & {});
    readonly entrypoint?: string;
    readonly args?: readonly string[];
    readonly descriptorFile?: string;
    readonly static?: Record<string, unknown>;
    readonly state?: StateTransportConfig;
    readonly exec?: ExecTransportConfig;
    readonly ipc?: IpcTransportConfig;
    readonly opRouting?: Record<string, readonly string[]>;
    readonly health?: ProviderHealthConfig;
}
export interface CapabilitiesManifest {
    readonly spiVersion: SpiVersion;
    readonly plugin: string;
    readonly version: string;
    readonly catalog?: string;
    readonly provides?: readonly CapabilitiesProvidesEntry[];
    readonly consumes?: ReadonlyArray<{
        readonly contract: string;
        readonly contractRange?: string;
        readonly contractUri?: string;
        readonly cardinality?: Cardinality;
        readonly required?: boolean;
        readonly requiredFeatures?: readonly string[];
        readonly optionalFeatures?: readonly string[];
        readonly fallback?: string;
    }>;
    readonly subscribes?: ReadonlyArray<{
        readonly contract: string;
        readonly contractUri?: string;
        readonly events?: readonly string[];
    }>;
}
export interface ContractNamespaceInfo {
    readonly id: string;
    readonly tier: NamespaceTier;
    readonly owner: string | null;
    readonly name: string;
    readonly epoch: string;
    readonly major: number;
    readonly minor: number | null;
    readonly preReleaseChannel: boolean;
}
export type ContractLocationKind = 'local-file' | 'local-registry' | 'local-domain-mirror' | 'local-mirror' | 'remote-direct' | 'remote-loopback' | 'remote-domain' | 'remote-registry' | (string & {});
export interface ResolvedContractUri {
    readonly ok: true;
    readonly input: string;
    readonly normalizedRef?: string;
    readonly locationKind: ContractLocationKind;
    readonly scheme: string;
    readonly authority: string;
    readonly contractId: string | null;
    readonly slug: string | null;
    readonly namespace: ContractNamespaceInfo | null;
    readonly requestedVersion: string | null;
    readonly requestedRange: string | null;
    readonly resolvedContractUri: string;
    readonly resolvedTckUri: string | null;
    readonly resolvedVersionsUri: string | null;
    readonly localRootDir?: string;
    readonly localContractPath?: string;
    readonly localTckPath?: string;
    readonly localVersionsPath?: string | null;
    readonly localDir?: string;
    readonly searchRoots?: readonly string[];
    readonly wellKnownUri: string | null;
    readonly integrityUri: string | null;
    readonly authTokenEnv?: string | null;
    readonly verifyIntegrity?: boolean;
    readonly candidateCatalogs?: readonly string[];
}
export interface FailedUriResolution {
    readonly ok: false;
    readonly code?: SpiErrorCode;
    readonly error: string;
}
export type ContractUriResolution = ResolvedContractUri | FailedUriResolution;
export interface RegistryProviderEntry {
    readonly id: string;
    readonly providerId: string;
    readonly contractId: string;
    readonly contract?: string;
    readonly contractVersion?: string | null;
    readonly pluginName?: string | null;
    readonly pluginVersion?: string | null;
    readonly repositoryUrl?: string | null;
    readonly marketplace?: string | null;
    readonly tckPassed?: boolean;
    readonly tckChecksPassed?: number;
    readonly tckChecksTotal?: number;
    readonly tckSha256?: string | null;
    readonly publisherHandle?: string | null;
    readonly trust?: string;
    readonly summary?: string | null;
    readonly catalogId?: string;
    readonly source?: string;
    readonly createdAt?: string;
    readonly updatedAt?: string;
}
export interface RegistryLockProviderEntry {
    readonly contractVersion?: string;
    readonly entrypointSha256?: string;
}
export interface RegistryLockEntry {
    readonly contract: string;
    readonly resolvedVersion: string | null;
    readonly resolvedUri: string;
    readonly contractSha256: string;
    readonly tckUrl: string | null;
    readonly tckSha256: string | null;
    readonly providers?: Readonly<Record<string, RegistryLockProviderEntry>>;
}
export interface RegistryLockfile {
    readonly spiVersion: SpiVersion;
    readonly generatedAt: string;
    readonly contracts: Record<string, RegistryLockEntry>;
}
export interface LockVerifyMismatch {
    readonly contract: string;
    readonly artifact: 'contract' | 'tck' | 'provider';
    readonly uri: string;
    readonly expectedSha256: string;
    readonly actualSha256: string | null;
    readonly reason: string;
}
export interface LockVerifyResult {
    readonly ok: boolean;
    readonly lockfilePath: string;
    readonly verified: readonly string[];
    readonly mismatches: readonly LockVerifyMismatch[];
    readonly missing: readonly string[];
    readonly error?: string;
}
