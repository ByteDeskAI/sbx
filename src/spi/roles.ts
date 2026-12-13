import type { AgentMessagingV1SendParams, AgentTargetInfo, VoiceDirectivesResult }
  from '../../vendor/harness-spi/generated-contracts.mts';

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
}

export function voice(value: unknown): value is VoiceDirectivesResult {
  return !!value && typeof value === 'object' &&
    'profileId' in value && typeof value.profileId === 'string' &&
    'standard' in value && typeof value.standard === 'string' &&
    'systemPrompt' in value && typeof value.systemPrompt === 'string' && !!value.systemPrompt.trim() &&
    'doRules' in value && strings(value.doRules) &&
    'dontRules' in value && strings(value.dontRules) &&
    'checklist' in value && strings(value.checklist);
}

export function notification(to: string, body: string, run: string, generation?: string | number): AgentMessagingV1SendParams {
  return { to, body, correlationId: generation === undefined ? run : `${run}:${generation}` };
}

type Target = Pick<AgentTargetInfo, 'id' | 'harness' | 'status'>;
interface Targets {
  readonly targets: Target[];
  readonly defaultTarget: string | null;
}

function target(value: unknown): value is Target {
  return !!value && typeof value === 'object' && 'id' in value && typeof value.id === 'string' && !!value.id &&
    'harness' in value && typeof value.harness === 'string' && !!value.harness &&
    'status' in value && (value.status === 'ready' || value.status === 'unavailable' ||
      value.status === 'degraded' || value.status === 'unknown');
}

export function availableTargets(value: unknown): Targets | null {
  if (!value || typeof value !== 'object' || !('targets' in value) || !Array.isArray(value.targets)) return null;
  const items: unknown[] = value.targets;
  if (!items.every(target) || new Set(items.map(item => item.id)).size !== items.length) return null;
  const targets = items.filter(item => item.status === 'ready' || item.status === 'degraded');
  const preferred = 'defaultTarget' in value ? value.defaultTarget : null;
  if (preferred != null && typeof preferred !== 'string') return null;
  return { targets, defaultTarget: targets.find(item => item.id === preferred)?.id ?? null };
}

export function detectionIds(value: unknown): string[] | null {
  if (!value || typeof value !== 'object' || !('detectedIds' in value) || !strings(value.detectedIds) ||
      !('harnesses' in value) || !value.harnesses || typeof value.harnesses !== 'object' ||
      Array.isArray(value.harnesses)) return null;
  const harnesses = value.harnesses;
  if (!Object.values(harnesses).every((info: unknown) => !!info && typeof info === 'object' && !Array.isArray(info)) ||
      !value.detectedIds.every(id => !!id && Object.hasOwn(harnesses, id))) return null;
  return [...new Set(value.detectedIds)];
}
