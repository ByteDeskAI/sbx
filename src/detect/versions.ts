interface Bounds { low?: number[]; high?: number[] }
interface Interval { low: number[]; high: number[] | undefined; exact: boolean; size: number }
type Version = string | undefined;
// Runtime versions as intervals. `20` means every 20.x, so it is the interval from 20 up to 21.
// A range such as `>=20` or `^3.12` is an interval too. Two values agree when their intervals overlap.

const exact = /^v?(\d+(?:\.\d+){0,3})(?:\.[x*])*$/i;
const comparator = /^(>=|<=|>|<|=|\^|~)?\s*v?(\d+(?:\.\d+){0,3})(?:\.[x*])*$/i;

const segments = (text: string) => text.split('.').map(Number);

function compare(a: number[], b: number[]) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0) ? -1 : 1;
  }
  return 0;
}

// The first version after every version that starts with these segments.
const after = (parts: number[], index = parts.length - 1) => [...parts.slice(0, index), (parts[index] ?? 0) + 1];

function one(text: string): Bounds | undefined {
  const [, operator = '', version] = comparator.exec(text) ?? [];
  if (!version) return undefined;
  const parts = segments(version);
  if (operator === '>=') return { low: parts };
  if (operator === '>') return { low: after(parts) };
  if (operator === '<') return { high: parts };
  if (operator === '<=') return { high: after(parts) };
  if (operator === '~') return { low: parts, high: after(parts, Math.min(1, parts.length - 1)) };
  if (operator === '^') {
    // As npm reads it: the first segment that is not zero may not change.
    const fixed = parts.findIndex((part) => part !== 0);
    return { low: parts, high: after(parts, fixed === -1 ? parts.length - 1 : fixed) };
  }
  return { low: parts, high: after(parts) };
}

/** The interval a version or a range names, or undefined for text that is neither, such as `lts/iron`. */
export function versionInterval(value: Version): Interval | undefined {
  const text = String(value ?? '').trim();
  if (!text || text.includes('||')) return undefined;
  let low = [0];
  let high;
  for (const part of text.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/)) {
    const interval = one(part);
    if (!interval) return undefined;
    if (interval.low && compare(interval.low, low) > 0) low = interval.low;
    if (interval.high && (!high || compare(interval.high, high) < 0)) high = interval.high;
  }
  const match = exact.exec(text)?.[1];
  return { low, high, exact: match !== undefined, size: match ? segments(match).length : 0 };
}

const overlap = (a: Interval, b: Interval) => (!a.high || compare(b.low, a.high) < 0) && (!b.high || compare(a.low, b.high) < 0);

/** Whether two versions or ranges can both hold: `20` and `20.11.1`, or `>=20` and `20.11`. */
export function versionsAgree(a: Version, b: Version): boolean {
  if (a === b) return true;
  const [first, second] = [versionInterval(a), versionInterval(b)];
  return !!first && !!second && overlap(first, second);
}

/**
 * The most specific of several agreeing versions, or undefined when two of them disagree. Ranges
 * count only beside an exact version: two different ranges alone are left for a person.
 */
export function reconcileVersions(values: readonly string[]): Version {
  const distinct = [...new Set(values)];
  if (distinct.length === 1) return distinct[0];
  const intervals: { value: string; interval: Interval }[] = [];
  for (const value of distinct) {
    const interval = versionInterval(value);
    if (!interval) return undefined;
    intervals.push({ value, interval });
  }
  if (!intervals.every((a) => intervals.every((b) => overlap(a.interval, b.interval)))) return undefined;
  const [best, next] = intervals.filter(({ interval }) => interval.exact).sort((a, b) => b.interval.size - a.interval.size);
  // `20.0` and `20.00` are one version written twice. Neither is more specific.
  return best && (!next || next.interval.size < best.interval.size || compare(next.interval.low, best.interval.low) === 0)
    ? best.value : undefined;
}

/** Whether an installed version, such as `20.11.1`, is one the repo asks for, such as `20` or `>=18`. */
export const satisfies = (installed: Version, wanted: Version): boolean => wanted === undefined || versionsAgree(installed, wanted);
