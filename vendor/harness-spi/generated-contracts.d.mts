import type { SpiContractDef, SpiOperationDef } from './types.mts';
export interface WakeReceipt {
    readonly requestId: string;
    readonly state: 'unknown' | 'pending' | 'accepted' | 'declined';
}
export interface SessionWakeupV1CapabilitiesParams {
}
export interface SessionWakeupV1CapabilitiesResult {
    readonly modes: ('notify' | 'resume' | 'launch')[];
}
export interface SessionWakeupV1WakeParams {
    readonly requestId: string;
    readonly mode: 'notify' | 'resume' | 'launch';
}
export interface SessionWakeupV1WakeResult {
    readonly requestId: string;
    readonly state: 'unknown' | 'pending' | 'accepted' | 'declined';
}
export interface SessionWakeupV1StatusParams {
    readonly requestId: string;
}
export interface SessionWakeupV1StatusResult {
    readonly requestId: string;
    readonly state: 'unknown' | 'pending' | 'accepted' | 'declined';
}
export interface SessionWakeupV1 extends SpiContractDef<'session-wakeup@1', 'singleton', {
    capabilities: SpiOperationDef<SessionWakeupV1CapabilitiesParams, SessionWakeupV1CapabilitiesResult>;
    wake: SpiOperationDef<SessionWakeupV1WakeParams, SessionWakeupV1WakeResult>;
    status: SpiOperationDef<SessionWakeupV1StatusParams, SessionWakeupV1StatusResult>;
}, Record<string, Record<string, unknown>>> {
}
export type SessionWakeupV1ErrorCode = 'INVALID_PARAMS' | 'UNAVAILABLE';
/** Detected AI coding harness inventory record. */
export interface HarnessInfo {
    readonly id?: string;
    /** Absolute or tilde-expanded configuration directory path. */
    readonly configDir?: string | null;
    /** Generic harness adapter identifier (preferred over deprecated rulebookAdapter). */
    readonly adapter?: string | null;
    /** Optional provider or harness-specific metadata map. */
    readonly metadata?: Record<string, unknown> | null;
    /** @deprecated DEPRECATED: Consumer-specific adapter name; use generic "adapter" and "metadata" instead. Retained for backward compatibility. */
    readonly rulebookAdapter?: string | null;
    readonly binaryVersion?: string | null;
    readonly version?: string | null;
    readonly detected?: boolean;
    readonly [key: string]: unknown;
}
export interface HarnessDiscoveryV1DetectParams {
    readonly scope?: 'global' | 'project';
    readonly repoRoot?: string | null;
}
export interface HarnessDiscoveryV1DetectResult {
    readonly detectedIds: string[];
    readonly harnesses: Record<string, HarnessInfo>;
    readonly updatedAt?: string | null;
}
export interface HarnessDiscoveryV1ResolveHomesResult {
    readonly homes: Record<string, string>;
    readonly updatedAt?: string | null;
}
export interface HarnessDiscoveryV1GetHarnessParams {
    readonly id: string;
}
export interface HarnessDiscoveryV1GetHarnessResult {
    readonly harness: HarnessInfo | null;
}
export interface HarnessDiscoveryV1ScanParams {
    readonly scope?: 'global' | 'project';
    readonly repoRoot?: string | null;
}
export interface HarnessDiscoveryV1ScanResult {
    readonly detectedIds: string[];
    readonly updatedAt?: string;
}
export interface HarnessDiscoveryV1InstructionChangedEvent {
    readonly scope: string;
    readonly harness: string | null;
    readonly file: string | null;
    readonly workspace?: string | null;
}
export interface HarnessDiscoveryV1PolicyChangedEvent {
    readonly scope: string;
    readonly harness: string | null;
    readonly file: string | null;
    readonly workspace?: string | null;
}
export interface HarnessDiscoveryV1HarnessInstalledEvent {
    readonly harness: string;
}
export interface HarnessDiscoveryV1HarnessRemovedEvent {
    readonly harness: string;
}
export interface HarnessDiscoveryV1CatalogUpdatedEvent {
    readonly catalogVersion?: string;
}
export interface HarnessDiscoveryV1 extends SpiContractDef<'harness-discovery@1', 'singleton', {
    detect: SpiOperationDef<HarnessDiscoveryV1DetectParams, HarnessDiscoveryV1DetectResult>;
    "resolve-homes": SpiOperationDef<Record<string, never>, HarnessDiscoveryV1ResolveHomesResult>;
    "get-harness": SpiOperationDef<HarnessDiscoveryV1GetHarnessParams, HarnessDiscoveryV1GetHarnessResult>;
    scan: SpiOperationDef<HarnessDiscoveryV1ScanParams, HarnessDiscoveryV1ScanResult>;
}, {
    "instruction.changed": HarnessDiscoveryV1InstructionChangedEvent;
    "policy.changed": HarnessDiscoveryV1PolicyChangedEvent;
    "harness.installed": HarnessDiscoveryV1HarnessInstalledEvent;
    "harness.removed": HarnessDiscoveryV1HarnessRemovedEvent;
    "catalog.updated": HarnessDiscoveryV1CatalogUpdatedEvent;
}> {
}
export type HarnessDiscoveryV1ErrorCode = 'INVALID_PARAMS' | 'UNSUPPORTED_OP' | 'UNAVAILABLE';
/** Normative gating verdict returned by a policy-guard@1 stage. */
export type PolicyDecision = 'allow' | 'ask' | 'deny';
export declare const POLICYDECISION_VALUES: readonly PolicyDecision[];
export interface PolicyVerdict {
    readonly decision: PolicyDecision;
    readonly reason?: string | null;
    readonly justification?: string | null;
    readonly ruleId?: string | null;
    readonly provider?: string | null;
    readonly failClosed?: boolean;
}
export interface PolicyGuardV1EvaluateCommandParams {
    readonly command: string;
    readonly cwd?: string | null;
    readonly harness?: string | null;
    readonly env?: Record<string, string>;
}
export interface PolicyGuardV1EvaluateNetworkParams {
    readonly url: string;
    readonly method?: string;
    readonly harness?: string | null;
}
export interface PolicyGuardV1EvaluateFileWriteParams {
    readonly path: string;
    readonly harness?: string | null;
}
export interface PolicyGuardV1VerdictDeniedEvent {
    readonly ruleId?: string | null;
    readonly reason?: string | null;
}
export interface PolicyGuardV1VerdictEscalatedEvent {
    readonly ruleId?: string | null;
    readonly reason?: string | null;
}
export interface PolicyGuardV1 extends SpiContractDef<'policy-guard@1', 'pipeline', {
    "evaluate-command": SpiOperationDef<PolicyGuardV1EvaluateCommandParams, PolicyVerdict>;
    "evaluate-network": SpiOperationDef<PolicyGuardV1EvaluateNetworkParams, PolicyVerdict>;
    "evaluate-file-write": SpiOperationDef<PolicyGuardV1EvaluateFileWriteParams, PolicyVerdict>;
}, {
    "verdict.denied": PolicyGuardV1VerdictDeniedEvent;
    "verdict.escalated": PolicyGuardV1VerdictEscalatedEvent;
}> {
}
export type PolicyGuardV1ErrorCode = 'INVALID_PARAMS' | 'PERMISSION_DENIED' | 'TIMEOUT' | 'UNAVAILABLE';
export interface HarnessDefinition {
    readonly id: string;
    readonly name: string;
    readonly vendor?: string;
    readonly binaries?: string[];
    readonly globalPaths?: Record<string, unknown>;
    readonly projectMarkers?: string[];
    readonly capabilities?: Record<string, unknown>;
    /** Generic harness adapter identifier (preferred over deprecated rulebookAdapter). */
    readonly adapter?: string | null;
    /** Optional harness-specific metadata map. */
    readonly metadata?: Record<string, unknown> | null;
    /** @deprecated DEPRECATED: Consumer-specific adapter name; use generic "adapter" and "metadata" instead. Retained for backward compatibility. */
    readonly rulebookAdapter?: string | null;
    readonly [key: string]: unknown;
}
export interface HarnessCatalogV1ListDefinitionsResult {
    readonly definitions: HarnessDefinition[];
}
export interface HarnessCatalogV1 extends SpiContractDef<'harness-catalog@1', 'collection', {
    "list-definitions": SpiOperationDef<Record<string, never>, HarnessCatalogV1ListDefinitionsResult>;
}, Record<string, Record<string, unknown>>> {
}
export type HarnessCatalogV1ErrorCode = 'UNAVAILABLE';
export interface ContextItem {
    readonly id: string;
    readonly priority?: number;
    readonly tokens?: number;
    readonly markdown: string;
}
export interface ContextProviderV1CollectParams {
    readonly repoRoot?: string | null;
    readonly harness?: string | null;
    readonly maxTokens?: number;
}
export interface ContextProviderV1CollectResult {
    readonly items: ContextItem[];
}
export interface ContextProviderV1 extends SpiContractDef<'context-provider@1', 'collection', {
    collect: SpiOperationDef<ContextProviderV1CollectParams, ContextProviderV1CollectResult>;
}, Record<string, Record<string, unknown>>> {
}
export type ContextProviderV1ErrorCode = 'INVALID_PARAMS' | 'UNAVAILABLE';
export interface AgentMessage {
    readonly id?: string;
    readonly from?: string;
    readonly to?: string;
    readonly room?: string | null;
    readonly body?: string;
    readonly correlationId?: string | null;
    readonly timestamp?: string;
    readonly subject?: string;
    readonly marker?: string;
    readonly needs?: string;
    readonly refs?: string[];
    /** Exact parent message identifier. */
    readonly replyTo?: string;
    /** Idempotency key for one immutable submission. */
    readonly submissionId?: string;
    /** Stable group for related exchanges. */
    readonly conversationId?: string;
    readonly ttlSeconds?: number;
    /** Absolute RFC 3339 deadline. */
    readonly deadline?: string;
    readonly disposition?: 'handled' | 'rejected' | 'deferred';
    /** Canonical mailboxes alerted by this post, including responders. */
    readonly mentions?: string[];
    /** Canonical mailboxes asked to answer this post. */
    readonly responders?: string[];
    /** Responders still pending on a directed outstanding request. */
    readonly awaiting?: string[];
    readonly [key: string]: unknown;
}
export interface AgentMessagingRoom {
    readonly id: string;
    readonly name?: string | null;
    readonly topic?: string | null;
    readonly memberCount?: number | null;
    readonly members?: string[];
    readonly createdAt?: string | null;
}
export type AgentMessagingPeerStatus = 'online' | 'idle' | 'offline' | 'unknown';
export declare const AGENTMESSAGINGPEERSTATUS_VALUES: readonly AgentMessagingPeerStatus[];
export interface AgentMessagingPeer {
    readonly id: string;
    readonly name?: string | null;
    readonly harness?: string | null;
    readonly status?: AgentMessagingPeerStatus;
    readonly rooms?: string[];
    readonly lastSeenAt?: string | null;
}
export interface AgentMessagingV1StatusResult {
    readonly connected: boolean;
    readonly identity?: string | null;
    readonly transport?: string;
    /** Resolved mailbox address for this session. */
    readonly endpoint?: string;
    /** Verified role of the active mailbox. Omit for viewers or unbound sessions. */
    readonly actorKind?: 'agent' | 'operator';
}
export interface AgentMessagingV1SendParams {
    readonly to: string;
    readonly room?: string | null;
    readonly body: string;
    readonly correlationId?: string | null;
    readonly subject?: string;
    readonly marker?: string;
    readonly needs?: string;
    readonly refs?: string[];
    /** Exact parent message identifier. */
    readonly replyTo?: string;
    /** Idempotency key for one immutable submission. */
    readonly submissionId?: string;
    /** Stable group for related exchanges. */
    readonly conversationId?: string;
    readonly ttlSeconds?: number;
    /** Absolute RFC 3339 deadline. */
    readonly deadline?: string;
    /** Room members to alert by handle or address. Requires mentions. */
    readonly mentions?: string[];
    /** Members expected to answer. Also alerts them. Requires mentions. */
    readonly responders?: string[];
}
export interface AgentMessagingV1SendResult {
    readonly delivered: boolean;
    readonly messageId?: string | null;
    readonly failures?: string[];
    readonly receipts?: string[];
    /** Canonical mailboxes alerted by this post, including responders. */
    readonly mentions?: string[];
    /** Canonical mailboxes asked to answer this post. */
    readonly responders?: string[];
}
export interface AgentMessagingV1InboxParams {
    readonly limit?: number;
    /** Opaque checkpoint for this session only. */
    readonly cursor?: string;
    /** Only posts alerting this mailbox. Requires mentions. Keep a separate cursor per filter. */
    readonly mentionedOnly?: boolean;
}
export interface AgentMessagingV1InboxResult {
    readonly messages: AgentMessage[];
    readonly nextCursor?: string;
}
export interface AgentMessagingRoomsParams {
    readonly includeArchived?: boolean;
    readonly limit?: number;
}
export interface AgentMessagingRoomsResult {
    readonly rooms: AgentMessagingRoom[];
}
export interface AgentMessagingPeersParams {
    readonly room?: string | null;
    readonly status?: 'online' | 'idle' | 'offline' | 'all';
    readonly limit?: number;
}
export interface AgentMessagingPeersResult {
    readonly peers: AgentMessagingPeer[];
}
export interface AgentMessagingAckParams {
    readonly messageId: string;
    readonly identity?: string | null;
    readonly status?: 'handled' | 'rejected' | 'deferred';
    readonly note?: string | null;
}
export interface AgentMessagingAckResult {
    readonly acknowledged: boolean;
    readonly messageId: string;
    readonly acknowledgedAt?: string | null;
    readonly status?: 'handled' | 'rejected' | 'deferred';
}
export interface AgentMessagingWebhookVerifyParams {
    /** Raw serialized webhook request body. */
    readonly payload: string;
    /** Signature header value (e.g. sha256=<hex>). */
    readonly signature: string;
    /** Optional timestamp header value for replay-skew protection. */
    readonly timestamp?: string | null;
    /** Optional normalized lowercase HTTP headers. */
    readonly headers?: Record<string, string>;
    /** Optional secret alias or endpoint key when verifying multiple webhook sources. */
    readonly secretRef?: string | null;
    readonly maxSkewSeconds?: number;
}
export interface AgentMessagingWebhookVerifyResult {
    readonly valid: boolean;
    readonly reason?: string | null;
    readonly verifiedAt?: string | null;
    readonly keyId?: string | null;
}
export interface AgentMessagingV1AskParams {
    readonly to: string;
    readonly room?: string | null;
    readonly body: string;
    readonly correlationId?: string | null;
    readonly subject?: string;
    readonly marker?: string;
    readonly needs?: string;
    readonly refs?: string[];
    /** Exact parent message identifier. */
    readonly replyTo?: string;
    /** Idempotency key for one immutable submission. */
    readonly submissionId?: string;
    /** Stable group for related exchanges. */
    readonly conversationId?: string;
    readonly ttlSeconds?: number;
    /** Absolute RFC 3339 deadline. */
    readonly deadline?: string;
    /** Room members to alert by handle or address. Requires mentions. */
    readonly mentions?: string[];
    /** Members expected to answer. Also alerts them. Requires mentions. */
    readonly responders?: string[];
}
export interface AgentMessagingV1AskResult {
    readonly delivered: boolean;
    readonly messageId?: string | null;
    readonly failures?: string[];
    readonly receipts?: string[];
    /** Canonical mailboxes alerted by this post, including responders. */
    readonly mentions?: string[];
    /** Canonical mailboxes asked to answer this post. */
    readonly responders?: string[];
}
export interface AgentMessagingV1ReplyParams {
    readonly to?: string;
    readonly room?: string | null;
    readonly body: string;
    readonly correlationId?: string | null;
    readonly subject?: string;
    readonly marker?: string;
    readonly needs?: string;
    readonly refs?: string[];
    /** Exact parent message identifier. */
    readonly replyTo: string;
    /** Idempotency key for one immutable submission. */
    readonly submissionId?: string;
    /** Stable group for related exchanges. */
    readonly conversationId?: string;
    readonly ttlSeconds?: number;
    /** Absolute RFC 3339 deadline. */
    readonly deadline?: string;
    /** Room members to alert by handle or address. Requires mentions. */
    readonly mentions?: string[];
    /** Members expected to answer. Also alerts them. Requires mentions. */
    readonly responders?: string[];
}
export interface AgentMessagingV1ReplyResult {
    readonly delivered: boolean;
    readonly messageId?: string | null;
    readonly failures?: string[];
    readonly receipts?: string[];
    /** Canonical mailboxes alerted by this post, including responders. */
    readonly mentions?: string[];
    /** Canonical mailboxes asked to answer this post. */
    readonly responders?: string[];
}
export interface AgentMessagingV1OutstandingResult {
    readonly requests: AgentMessage[];
}
export interface AgentMessagingV1MessageReceivedEvent {
    readonly id: string;
    readonly from: string;
    readonly room?: string;
    readonly body?: string;
}
export interface AgentMessagingV1 extends SpiContractDef<'agent-messaging@1', 'singleton', {
    status: SpiOperationDef<Record<string, never>, AgentMessagingV1StatusResult>;
    send: SpiOperationDef<AgentMessagingV1SendParams, AgentMessagingV1SendResult>;
    inbox: SpiOperationDef<AgentMessagingV1InboxParams, AgentMessagingV1InboxResult>;
    rooms: SpiOperationDef<AgentMessagingRoomsParams, AgentMessagingRoomsResult>;
    peers: SpiOperationDef<AgentMessagingPeersParams, AgentMessagingPeersResult>;
    ack: SpiOperationDef<AgentMessagingAckParams, AgentMessagingAckResult>;
    "webhook-verify": SpiOperationDef<AgentMessagingWebhookVerifyParams, AgentMessagingWebhookVerifyResult>;
    ask: SpiOperationDef<AgentMessagingV1AskParams, AgentMessagingV1AskResult>;
    reply: SpiOperationDef<AgentMessagingV1ReplyParams, AgentMessagingV1ReplyResult>;
    outstanding: SpiOperationDef<Record<string, never>, AgentMessagingV1OutstandingResult>;
}, {
    "message.received": AgentMessagingV1MessageReceivedEvent;
}> {
}
export type AgentMessagingV1ErrorCode = 'INVALID_PARAMS' | 'UNAVAILABLE' | 'PERMISSION_DENIED' | 'TIMEOUT' | 'SESSION_MISMATCH';
/** Open-extensible cadence for prose output. */
export type VoicePace = 'brisk' | 'measured' | 'deliberate' | 'relaxed' | (string & {});
export declare const KNOWN_VOICEPACE_VALUES: readonly string[];
/** Open-extensible policy governing domain jargon and controlled vocabularies. */
export type VoiceJargonPolicy = 'ban-unless-defined' | 'controlled-dictionary' | 'plain-everyday' | 'domain-precise' | (string & {});
export declare const KNOWN_VOICEJARGONPOLICY_VALUES: readonly string[];
/** Severity level for voice readability audit violations. */
export type VoiceAuditSeverity = 'info' | 'warn' | 'error';
export declare const VOICEAUDITSEVERITY_VALUES: readonly VoiceAuditSeverity[];
export interface VoiceProfileSpec {
    readonly profileId: string;
    readonly name: string;
    readonly standard: string;
    readonly version?: string;
    readonly tone: string;
    readonly pace: VoicePace;
    readonly readingGradeTarget: number;
    readonly maxSentenceWords: number;
    readonly activeVoiceRequired: boolean;
    readonly jargonPolicy: VoiceJargonPolicy;
    readonly formattingRules: string[];
    readonly principles: string[];
}
export interface VoiceDirectivesResult {
    readonly profileId: string;
    readonly standard: string;
    readonly systemPrompt: string;
    readonly doRules: string[];
    readonly dontRules: string[];
    readonly checklist: string[];
}
export interface VoiceTextMetrics {
    readonly wordCountBefore: number;
    readonly wordCountAfter: number;
    readonly sentenceCountBefore: number;
    readonly sentenceCountAfter: number;
    readonly avgSentenceWordsBefore: number;
    readonly avgSentenceWordsAfter: number;
    readonly estimatedGradeBefore: number;
    readonly estimatedGradeAfter: number;
    readonly readingTimeSecAfter: number;
}
export interface VoiceTransformResult {
    readonly profileId: string;
    readonly standard: string;
    readonly originalText: string;
    readonly transformedText: string;
    readonly appliedRules: string[];
    readonly metrics: VoiceTextMetrics;
}
export interface VoiceAuditViolation {
    readonly ruleId: string;
    readonly severity: VoiceAuditSeverity;
    readonly message: string;
    readonly excerpt?: string;
    readonly suggestion?: string;
}
export interface VoiceAuditMetrics {
    readonly wordCount: number;
    readonly sentenceCount: number;
    readonly avgSentenceWords: number;
    readonly maxSentenceWordsFound: number;
    readonly estimatedGrade: number;
}
export interface VoiceAuditResult {
    readonly profileId: string;
    readonly standard: string;
    readonly score: number;
    readonly passed: boolean;
    readonly violations: VoiceAuditViolation[];
    readonly metrics: VoiceAuditMetrics;
}
export interface VoiceProfileV01RenderDirectivesParams {
    readonly audience?: string;
    readonly channel?: 'chat' | 'cli' | 'docs' | 'speech' | 'email';
    readonly task?: string;
    readonly intensity?: number;
}
export interface VoiceProfileV01TransformTextParams {
    readonly text: string;
    readonly audience?: string;
    readonly contentType?: 'procedural' | 'descriptive' | 'summary' | 'general';
}
export interface VoiceProfileV01AuditTextParams {
    readonly text: string;
    readonly contentType?: 'procedural' | 'descriptive' | 'summary' | 'general';
}
export interface VoiceProfileV01ProfileUpdatedEvent {
    readonly profileId: string;
    readonly standard: string;
}
export interface VoiceProfileV01 extends SpiContractDef<'voice-profile@0.1', 'singleton', {
    "get-profile": SpiOperationDef<Record<string, never>, VoiceProfileSpec>;
    "render-directives": SpiOperationDef<VoiceProfileV01RenderDirectivesParams, VoiceDirectivesResult>;
    "transform-text": SpiOperationDef<VoiceProfileV01TransformTextParams, VoiceTransformResult>;
    "audit-text": SpiOperationDef<VoiceProfileV01AuditTextParams, VoiceAuditResult>;
}, {
    "profile.updated": VoiceProfileV01ProfileUpdatedEvent;
}> {
}
export type VoiceProfileV01ErrorCode = 'INVALID_PARAMS' | 'UNSUPPORTED_OP';
/** Enforcement severity of a rulebook entry. */
export type RulebookRuleSeverity = 'error' | 'warn' | 'info';
export declare const RULEBOOKRULESEVERITY_VALUES: readonly RulebookRuleSeverity[];
export interface RulebookRuleSummary {
    readonly id: string;
    readonly scope: string;
    readonly title: string;
    readonly severity: RulebookRuleSeverity;
    readonly source?: string | null;
    readonly tags?: string[];
}
export interface RulebookStatusResult {
    readonly initialized: boolean;
    readonly configPath?: string | null;
    readonly hubSource?: string | null;
    readonly inSync: boolean;
    readonly ruleCount: number;
    readonly updatedAt?: string | null;
}
export interface RulebookEffectiveRulesResult {
    readonly scope: string;
    readonly harness?: string | null;
    readonly rules: RulebookRuleSummary[];
    readonly renderedMarkdown?: string | null;
    readonly hash?: string | null;
}
export interface RulebookSyncResult {
    readonly synced: boolean;
    readonly updatedFiles: string[];
    readonly warnings?: string[];
}
export interface RulebookSubscribeResult {
    readonly subscribed: boolean;
    readonly source: string;
    readonly addedRules?: string[];
}
export interface RulebookExplainResult {
    readonly ruleId: string;
    readonly found: boolean;
    readonly source?: string | null;
    readonly precedence?: string[];
    readonly reason?: string | null;
}
export interface RulebookEngineV01StatusParams {
    readonly repoRoot?: string | null;
}
export interface RulebookEngineV01EffectiveRulesParams {
    readonly repoRoot?: string | null;
    readonly harness?: string | null;
    readonly scope?: 'global' | 'project' | 'merged';
}
export interface RulebookEngineV01SyncParams {
    readonly repoRoot?: string | null;
    readonly checkOnly?: boolean;
    readonly fetch?: boolean;
}
export interface RulebookEngineV01SubscribeParams {
    readonly source: string;
    readonly repoRoot?: string | null;
    readonly rules?: string[];
}
export interface RulebookEngineV01ExplainParams {
    readonly ruleId: string;
    readonly repoRoot?: string | null;
    readonly harness?: string | null;
}
export interface RulebookEngineV01RulesSyncedEvent {
    readonly scope: string;
    readonly repoRoot?: string | null;
    readonly updatedCount: number;
}
export interface RulebookEngineV01RulesUpdatedEvent {
    readonly ruleId: string;
    readonly source?: string | null;
}
export interface RulebookEngineV01 extends SpiContractDef<'rulebook-engine@0.1', 'singleton', {
    status: SpiOperationDef<RulebookEngineV01StatusParams, RulebookStatusResult>;
    "effective-rules": SpiOperationDef<RulebookEngineV01EffectiveRulesParams, RulebookEffectiveRulesResult>;
    sync: SpiOperationDef<RulebookEngineV01SyncParams, RulebookSyncResult>;
    subscribe: SpiOperationDef<RulebookEngineV01SubscribeParams, RulebookSubscribeResult>;
    explain: SpiOperationDef<RulebookEngineV01ExplainParams, RulebookExplainResult>;
}, {
    "rules.synced": RulebookEngineV01RulesSyncedEvent;
    "rules.updated": RulebookEngineV01RulesUpdatedEvent;
}> {
}
export type RulebookEngineV01ErrorCode = 'INVALID_PARAMS' | 'UNSUPPORTED_OP' | 'UNAVAILABLE';
/** Operational readiness state of the backing secret store. */
export type SecretBackendHealth = 'healthy' | 'locked' | 'unreachable' | 'unconfigured';
export declare const SECRETBACKENDHEALTH_VALUES: readonly SecretBackendHealth[];
export interface SecretResolveEnvResult {
    readonly env: Record<string, string>;
    readonly resolvedNames: string[];
    readonly missingNames?: string[];
    readonly backend: string;
}
export interface SecretListNamesResult {
    readonly names: string[];
    readonly namespace?: string | null;
    readonly backend: string;
}
export interface SecretProvisionResult {
    readonly provisioned: boolean;
    readonly names: string[];
    readonly target: string;
    readonly message?: string | null;
}
export interface SecretHealthResult {
    readonly ok: boolean;
    readonly status: SecretBackendHealth;
    readonly backend: string;
    readonly detail?: string | null;
}
export interface SecretProviderV01ResolveEnvParams {
    readonly names: string[];
    readonly namespace?: string | null;
    readonly environment?: string | null;
    readonly repoRoot?: string | null;
}
export interface SecretProviderV01ListNamesParams {
    readonly namespace?: string | null;
    readonly environment?: string | null;
    readonly prefix?: string | null;
}
export interface SecretProviderV01ProvisionParams {
    readonly names: string[];
    readonly target: string;
    readonly namespace?: string | null;
    readonly environment?: string | null;
    readonly dryRun?: boolean;
}
export interface SecretProviderV01HealthParams {
    readonly namespace?: string | null;
}
export interface SecretProviderV01SecretRotatedEvent {
    readonly name: string;
    readonly namespace?: string | null;
}
export interface SecretProviderV01SecretProvisionedEvent {
    readonly target: string;
    readonly count: number;
}
export interface SecretProviderV01 extends SpiContractDef<'secret-provider@0.1', 'singleton', {
    "resolve-env": SpiOperationDef<SecretProviderV01ResolveEnvParams, SecretResolveEnvResult>;
    "list-names": SpiOperationDef<SecretProviderV01ListNamesParams, SecretListNamesResult>;
    provision: SpiOperationDef<SecretProviderV01ProvisionParams, SecretProvisionResult>;
    health: SpiOperationDef<SecretProviderV01HealthParams, SecretHealthResult>;
}, {
    "secret.rotated": SecretProviderV01SecretRotatedEvent;
    "secret.provisioned": SecretProviderV01SecretProvisionedEvent;
}> {
}
export type SecretProviderV01ErrorCode = 'INVALID_PARAMS' | 'PERMISSION_DENIED' | 'UNAVAILABLE' | 'TIMEOUT';
/** Gating decision produced by scan-payload pipeline stages. */
export type DlpDecision = 'allow' | 'ask' | 'deny';
export declare const DLPDECISION_VALUES: readonly DlpDecision[];
/** Severity level of a detected sensitive-data finding. */
export type DlpSeverity = 'low' | 'medium' | 'high' | 'critical';
export declare const DLPSEVERITY_VALUES: readonly DlpSeverity[];
export interface DlpFinding {
    readonly ruleId: string;
    readonly category: string;
    readonly severity: DlpSeverity;
    readonly path?: string | null;
    readonly matchPreview?: string | null;
    readonly message?: string | null;
}
export interface DlpScanResult {
    readonly decision: DlpDecision;
    readonly clean: boolean;
    readonly findings: DlpFinding[];
    readonly findingCount: number;
    readonly reason?: string | null;
    readonly provider?: string | null;
    readonly failClosed?: boolean;
}
export interface DlpRedactResult {
    readonly clean: boolean;
    readonly changed: boolean;
    readonly redactedText?: string | null;
    readonly redactedPayload?: Record<string, unknown> | null;
    readonly findings: DlpFinding[];
    readonly findingCount: number;
    readonly provider?: string | null;
}
export interface DlpSanitizerV01ScanPayloadParams {
    readonly text?: string | null;
    readonly payload?: Record<string, unknown> | null;
    readonly direction?: 'egress' | 'ingress' | 'internal';
    readonly channel?: string | null;
    readonly failOnSeverity?: DlpSeverity;
}
export interface DlpSanitizerV01RedactPayloadParams {
    readonly text?: string | null;
    readonly payload?: Record<string, unknown> | null;
    readonly replacement?: string;
    readonly direction?: 'egress' | 'ingress' | 'internal';
    readonly channel?: string | null;
}
export interface DlpSanitizerV01DlpFindingBlockedEvent {
    readonly ruleId: string;
    readonly category: string;
    readonly severity: DlpSeverity;
    readonly channel?: string | null;
}
export interface DlpSanitizerV01DlpPayloadRedactedEvent {
    readonly findingCount: number;
    readonly channel?: string | null;
}
export interface DlpSanitizerV01 extends SpiContractDef<'dlp-sanitizer@0.1', 'pipeline', {
    "scan-payload": SpiOperationDef<DlpSanitizerV01ScanPayloadParams, DlpScanResult>;
    "redact-payload": SpiOperationDef<DlpSanitizerV01RedactPayloadParams, DlpRedactResult>;
}, {
    "dlp.finding.blocked": DlpSanitizerV01DlpFindingBlockedEvent;
    "dlp.payload.redacted": DlpSanitizerV01DlpPayloadRedactedEvent;
}> {
}
export type DlpSanitizerV01ErrorCode = 'INVALID_PARAMS' | 'PERMISSION_DENIED' | 'TIMEOUT' | 'UNAVAILABLE';
/** Availability status of an invocable agent target. */
export type AgentTargetStatus = 'ready' | 'unavailable' | 'degraded' | 'unknown';
export declare const AGENTTARGETSTATUS_VALUES: readonly AgentTargetStatus[];
export interface AgentTargetInfo {
    readonly id: string;
    readonly harness: string;
    readonly name?: string | null;
    readonly model?: string | null;
    readonly status: AgentTargetStatus;
    readonly capabilities?: string[];
}
export interface AgentListTargetsResult {
    readonly targets: AgentTargetInfo[];
    readonly defaultTarget?: string | null;
}
export interface AgentInvokeTurnResult {
    readonly ok: boolean;
    readonly target: string;
    readonly sessionId?: string | null;
    readonly output: string;
    readonly exitCode?: number | null;
    readonly durationMs?: number | null;
    readonly model?: string | null;
    readonly truncated?: boolean;
}
export interface AgentFanoutEntry {
    readonly target: string;
    readonly ok: boolean;
    readonly sessionId?: string | null;
    readonly output?: string | null;
    readonly error?: string | null;
    readonly durationMs?: number | null;
}
export interface AgentFanoutResult {
    readonly results: AgentFanoutEntry[];
    readonly succeeded: number;
    readonly failed: number;
    readonly durationMs?: number | null;
}
/** Lifecycle state of a tracked agent invocation session. */
export type AgentSessionStatus = 'active' | 'idle' | 'completed' | 'failed' | 'unknown';
export declare const AGENTSESSIONSTATUS_VALUES: readonly AgentSessionStatus[];
export interface AgentSessionSummary {
    readonly sessionId: string;
    readonly target: string;
    readonly harness: string;
    readonly status: AgentSessionStatus;
    readonly cwd?: string | null;
    readonly startedAt?: string | null;
    readonly updatedAt?: string | null;
}
export interface AgentListSessionsResult {
    readonly sessions: AgentSessionSummary[];
}
export interface AgentInvocationV01ListTargetsParams {
    readonly harness?: string | null;
    readonly includeUnavailable?: boolean;
}
export interface AgentInvocationV01InvokeTurnParams {
    readonly target?: string | null;
    readonly prompt: string;
    readonly cwd?: string | null;
    readonly sessionId?: string | null;
    readonly model?: string | null;
    readonly timeoutMs?: number;
    readonly readOnly?: boolean;
}
export interface AgentInvocationV01FanoutParams {
    readonly targets: string[];
    readonly prompt: string;
    readonly cwd?: string | null;
    readonly timeoutMs?: number;
    readonly maxConcurrency?: number;
    readonly readOnly?: boolean;
}
export interface AgentInvocationV01ListSessionsParams {
    readonly target?: string | null;
    readonly status?: AgentSessionStatus;
    readonly limit?: number;
}
export interface AgentInvocationV01InvocationCompletedEvent {
    readonly target: string;
    readonly sessionId?: string | null;
    readonly ok: boolean;
    readonly durationMs?: number | null;
}
export interface AgentInvocationV01InvocationFailedEvent {
    readonly target: string;
    readonly sessionId?: string | null;
    readonly error: string;
}
export interface AgentInvocationV01 extends SpiContractDef<'agent-invocation@0.1', 'singleton', {
    "list-targets": SpiOperationDef<AgentInvocationV01ListTargetsParams, AgentListTargetsResult>;
    "invoke-turn": SpiOperationDef<AgentInvocationV01InvokeTurnParams, AgentInvokeTurnResult>;
    fanout: SpiOperationDef<AgentInvocationV01FanoutParams, AgentFanoutResult>;
    "list-sessions": SpiOperationDef<AgentInvocationV01ListSessionsParams, AgentListSessionsResult>;
}, {
    "invocation.completed": AgentInvocationV01InvocationCompletedEvent;
    "invocation.failed": AgentInvocationV01InvocationFailedEvent;
}> {
}
export type AgentInvocationV01ErrorCode = 'INVALID_PARAMS' | 'UNSUPPORTED_OP' | 'UNAVAILABLE' | 'TIMEOUT';
/** Severity level for a plugin lifecycle audit finding. */
export type PluginFindingSeverity = 'error' | 'warn' | 'info';
export declare const PLUGINFINDINGSEVERITY_VALUES: readonly PluginFindingSeverity[];
export interface PluginAuditFinding {
    readonly code: string;
    readonly severity: PluginFindingSeverity;
    readonly message: string;
    readonly file?: string | null;
}
export interface PluginAuditResult {
    readonly ok: boolean;
    readonly plugin?: string | null;
    readonly version?: string | null;
    readonly findings: PluginAuditFinding[];
}
export interface PluginScaffoldResult {
    readonly ok: boolean;
    readonly outDir: string;
    readonly createdFiles: string[];
}
export interface PluginValidateDeployResult {
    readonly ok: boolean;
    readonly errors: string[];
    readonly warnings?: string[];
}
export interface PluginConfigureDeployResult {
    readonly ok: boolean;
    readonly updatedFiles: string[];
    readonly summary?: string | null;
}
export interface PluginBumpVersionResult {
    readonly ok: boolean;
    readonly oldVersion: string;
    readonly newVersion: string;
    readonly updatedFiles: string[];
}
export interface PluginVendorResult {
    readonly ok: boolean;
    readonly vendoredCount: number;
    readonly updatedFiles: string[];
}
export interface PluginLifecycleV01AuditParams {
    readonly repoRoot: string;
    readonly strict?: boolean;
}
export interface PluginLifecycleV01ScaffoldParams {
    readonly name: string;
    readonly dir: string;
    readonly template?: string | null;
    readonly description?: string | null;
}
export interface PluginLifecycleV01ValidateDeployParams {
    readonly repoRoot: string;
    readonly siteDir?: string | null;
}
export interface PluginLifecycleV01ConfigureDeployParams {
    readonly repoRoot: string;
    readonly domain?: string | null;
    readonly dryRun?: boolean;
}
export interface PluginLifecycleV01BumpVersionParams {
    readonly repoRoot: string;
    readonly version: string;
    readonly dryRun?: boolean;
}
export interface PluginLifecycleV01VendorParams {
    readonly repoRoot: string;
    readonly checkOnly?: boolean;
}
export interface PluginLifecycleV01PluginAuditedEvent {
    readonly plugin?: string | null;
    readonly ok: boolean;
    readonly findingCount: number;
}
export interface PluginLifecycleV01PluginVersionBumpedEvent {
    readonly plugin?: string | null;
    readonly oldVersion: string;
    readonly newVersion: string;
}
export interface PluginLifecycleV01 extends SpiContractDef<'plugin-lifecycle@0.1', 'singleton', {
    audit: SpiOperationDef<PluginLifecycleV01AuditParams, PluginAuditResult>;
    scaffold: SpiOperationDef<PluginLifecycleV01ScaffoldParams, PluginScaffoldResult>;
    "validate-deploy": SpiOperationDef<PluginLifecycleV01ValidateDeployParams, PluginValidateDeployResult>;
    "configure-deploy": SpiOperationDef<PluginLifecycleV01ConfigureDeployParams, PluginConfigureDeployResult>;
    "bump-version": SpiOperationDef<PluginLifecycleV01BumpVersionParams, PluginBumpVersionResult>;
    vendor: SpiOperationDef<PluginLifecycleV01VendorParams, PluginVendorResult>;
}, {
    "plugin.audited": PluginLifecycleV01PluginAuditedEvent;
    "plugin.version_bumped": PluginLifecycleV01PluginVersionBumpedEvent;
}> {
}
export type PluginLifecycleV01ErrorCode = 'INVALID_PARAMS' | 'UNSUPPORTED_OP' | 'UNAVAILABLE';
export interface GeneratedSpiContractRegistry {
    'session-wakeup@1': SessionWakeupV1;
    'harness-discovery@1': HarnessDiscoveryV1;
    'policy-guard@1': PolicyGuardV1;
    'harness-catalog@1': HarnessCatalogV1;
    'context-provider@1': ContextProviderV1;
    'agent-messaging@1': AgentMessagingV1;
    'voice-profile@0.1': VoiceProfileV01;
    'rulebook-engine@0.1': RulebookEngineV01;
    'secret-provider@0.1': SecretProviderV01;
    'dlp-sanitizer@0.1': DlpSanitizerV01;
    'agent-invocation@0.1': AgentInvocationV01;
    'plugin-lifecycle@0.1': PluginLifecycleV01;
}
