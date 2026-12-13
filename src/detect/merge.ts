import type { Evidence, Fact, Fields, Kind, Source, Tier, Value } from './facts.ts';

interface Head extends Fields { kind: Kind }
interface Group { kind: Kind; subject: Fields; facts: Fact[] }
interface Candidate { values: Fields; facts: Fact[] }
interface Override extends Fields { tier: Tier; detector: string; source: Source; agrees: boolean }
interface Choice extends Fields { evidence: Evidence[] }
export interface Merged extends Head {
  tier: Tier; review?: true; conflicts?: Value[]; evidence: Evidence[]; overridden: Override[];
}
export interface Decision extends Head {
  code: 'DETECT_CONFLICT'; tier: Tier; fields: Value[]; message: string; candidates: Choice[];
}
interface Result { facts: Merged[]; decisions: Decision[] }
interface Reconciler { pick: typeof reconcileVersions; agree: typeof versionsAgree }
import { evidenceOf, kinds, reviewTiers, subjectOf, tiers, valuesOf } from './facts.ts';
import { reconcileVersions, versionsAgree } from './versions.ts';

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const kindOrder = Object.keys(kinds);
const rank = (tier: Tier) => tiers.indexOf(tier);
const sourceOrder = (a: Evidence, b: Evidence) => order(a.file, b.file) || a.line - b.line || order(a.detector, b.detector);

// Fields whose values can agree without being equal. `20` and `20.11.1` name the same runtime, and
// the more specific one is kept.
const reconcilers: Partial<Record<Kind, Partial<Record<Value, Reconciler>>>> = { 'runtime-version': { version: { pick: reconcileVersions, agree: versionsAgree } } };

/** The distinct sources behind some facts, in a stable order. */
export function evidence(facts: readonly Fact[]): Evidence[] {
  const seen = new Map<string, Evidence>();
  for (const item of facts.map(evidenceOf)) seen.set(JSON.stringify([item.detector, item.file, item.line]), item);
  return [...seen.values()].sort(sourceOrder);
}

/**
 * Merges facts by trust tier.
 *
 * - Facts with the same kind and subject describe one thing and join up.
 * - The highest tier present wins. Lower facts are kept under `overridden`.
 * - Facts in the winning tier that agree share one result with all of their evidence.
 * - Runtime versions agree when one continues the other, or satisfies its range. The most specific is kept.
 * - Facts in the winning tier that disagree leave the field open and raise a DETECT_CONFLICT decision.
 *
 * The result depends only on the set of facts, never on their order.
 */
export function mergeFacts(facts: readonly Fact[]): Result {
  const groups = new Map<string, Group>();
  for (const item of facts) {
    const subject = subjectOf(item);
    const key = JSON.stringify([kindOrder.indexOf(item.kind), ...kinds[item.kind].subject.map((name) => subject[name] ?? null)]);
    const group = groups.get(key) ?? { kind: item.kind, subject, facts: [] };
    group.facts.push(item);
    groups.set(key, group);
  }

  const merged: Merged[] = [];
  const decisions: Decision[] = [];
  for (const group of groups.values()) {
    const top = Math.min(...group.facts.map(({ tier }) => rank(tier)));
    const winners = group.facts.filter(({ tier }) => rank(tier) === top);
    const chosen: Partial<Record<Value, string>> = {};
    const conflicts: Value[] = [];
    for (const name of kinds[group.kind].values) {
      const values = [...new Set(winners.map(item => item[name]).filter(value => value !== undefined))].sort();
      const settled = values.length === 1 ? values[0] : reconcilers[group.kind]?.[name]?.pick(values);
      if (settled !== undefined) chosen[name] = settled;
      else if (values.length > 1) conflicts.push(name);
    }
    const tier = tiers[top];
    if (!tier) throw new TypeError('A fact must have a known tier.');
    const head = { kind: group.kind, ...group.subject };
    merged.push({
      ...head, ...chosen, tier, ...(reviewTiers.includes(tier) ? { review: true } : {}),
      ...(conflicts.length ? { conflicts } : {}),
      evidence: evidence(winners),
      overridden: group.facts.filter((item) => rank(item.tier) > top)
        .map((item) => {
          const values = valuesOf(item);
          const agrees = kinds[group.kind].values.every(name => values[name] === undefined || !(name in chosen) || chosen[name] === values[name] ||
            Boolean(reconcilers[group.kind]?.[name]?.agree(chosen[name], values[name])));
          return { tier: item.tier, detector: item.detector, source: item.source, agrees, ...values };
        })
        .sort((a, b) => rank(a.tier) - rank(b.tier) ||
          sourceOrder({ ...a.source, detector: a.detector }, { ...b.source, detector: b.detector })),
    });
    if (!conflicts.length) continue;
    const candidates = new Map<string, Candidate>();
    for (const item of winners) {
      const values: Fields = Object.fromEntries(conflicts.filter((name) => name in item).map((name) => [name, item[name]]));
      if (!Object.keys(values).length) continue;
      const key = JSON.stringify(conflicts.map((name) => values[name] ?? null));
      const candidate = candidates.get(key) ?? { values, facts: [] };
      candidate.facts.push(item);
      candidates.set(key, candidate);
    }
    const label = Object.values(group.subject).join(' ');
    decisions.push({
      code: 'DETECT_CONFLICT', ...head, tier, fields: conflicts,
      message: `Two ${tier} sources disagree about the ${conflicts.join(' and ')} of ${group.kind} "${label}". Choose one.`,
      candidates: [...candidates.entries()].sort(([a], [b]) => order(a, b))
        .map(([, candidate]) => ({ ...candidate.values, evidence: evidence(candidate.facts) })),
    });
  }
  const position = ({ kind, ...rest }: Head) => JSON.stringify([String(kindOrder.indexOf(kind)).padStart(2, '0'),
    ...kinds[kind].subject.map((name) => String(rest[name] ?? ''))]);
  const byPosition = (a: Head, b: Head) => order(position(a), position(b));
  return { facts: merged.sort(byPosition), decisions: decisions.sort(byPosition) };
}
