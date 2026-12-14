import type { Data } from './compose/yaml.ts';

type Visit = { enter: unknown } | { leave: object };

/** Validate a JSON value without consuming the call stack or traversing shared subtrees twice. */
export function isData(value: unknown): value is Data {
  const pending: Visit[] = [{ enter: value }];
  const active = new WeakSet<object>();
  const checked = new WeakSet<object>();
  for (let visit = pending.pop(); visit; visit = pending.pop()) {
    if ('leave' in visit) {
      active.delete(visit.leave);
      checked.add(visit.leave);
      continue;
    }
    const item = visit.enter;
    if (item === null || typeof item === 'string' || typeof item === 'boolean' || Number.isFinite(item)) continue;
    if (typeof item !== 'object' || active.has(item)) return false;
    if (checked.has(item)) continue;
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) {
      return false;
    }
    active.add(item);
    pending.push({ leave: item });
    const children: readonly unknown[] = Array.isArray(item) ? item : Object.values(item);
    for (const child of children) pending.push({ enter: child });
  }
  return true;
}
