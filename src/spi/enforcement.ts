import type { DlpFinding, DlpScanResult, DlpRedactResult, PolicyVerdict, SecretResolveEnvResult }
  from '../../vendor/harness-spi/generated-contracts.mts';

function optionalText(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string';
}

export function verdict(value: unknown): value is PolicyVerdict {
  return !!value && typeof value === 'object' && 'decision' in value &&
    (value.decision === 'allow' || value.decision === 'deny' || value.decision === 'ask') &&
    (!('verdict' in value) || value.verdict === value.decision) &&
    (!('reason' in value) || optionalText(value.reason)) &&
    (!('ruleId' in value) || optionalText(value.ruleId)) &&
    (!('justification' in value) || optionalText(value.justification)) &&
    (!('provider' in value) || optionalText(value.provider)) &&
    (!('failClosed' in value) || typeof value.failClosed === 'boolean');
}

function finding(value: unknown): value is DlpFinding {
  return !!value && typeof value === 'object' && 'ruleId' in value && typeof value.ruleId === 'string' &&
    'category' in value && typeof value.category === 'string' && 'severity' in value &&
    (value.severity === 'low' || value.severity === 'medium' || value.severity === 'high' || value.severity === 'critical') &&
    (!('path' in value) || optionalText(value.path)) && (!('matchPreview' in value) || optionalText(value.matchPreview)) &&
    (!('message' in value) || optionalText(value.message));
}

type Findings = Pick<DlpScanResult, 'clean' | 'findings' | 'findingCount' | 'provider'>;

function findings(value: unknown): value is Findings {
  return !!value && typeof value === 'object' && 'clean' in value && typeof value.clean === 'boolean' &&
    'findings' in value && Array.isArray(value.findings) && value.findings.every(finding) &&
    'findingCount' in value && value.findingCount === value.findings.length &&
    (!('provider' in value) || optionalText(value.provider));
}

export function validScan(value: unknown): value is DlpScanResult {
  return findings(value) && verdict(value);
}

export function validRedaction(value: unknown): value is DlpRedactResult {
  return findings(value) && 'changed' in value && typeof value.changed === 'boolean' &&
    (!('redactedText' in value) || optionalText(value.redactedText)) &&
    (!('redactedPayload' in value) || value.redactedPayload === null ||
      (typeof value.redactedPayload === 'object' && !Array.isArray(value.redactedPayload)));
}

function names(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
}

export function validSecrets(value: unknown): value is SecretResolveEnvResult {
  return !!value && typeof value === 'object' && 'backend' in value &&
    typeof value.backend === 'string' && value.backend.trim().length > 0 &&
    'resolvedNames' in value && names(value.resolvedNames) &&
    (!('missingNames' in value) || names(value.missingNames)) &&
    'env' in value && !!value.env && typeof value.env === 'object' && !Array.isArray(value.env) &&
    Object.values(value.env).every((item: unknown) => typeof item === 'string');
}
