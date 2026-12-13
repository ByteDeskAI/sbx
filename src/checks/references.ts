import type { Reference, Value } from './contracts.ts';
import { references } from '../run/values.js';

function reference(value: unknown): value is Reference {
  return value !== null && typeof value === 'object' &&
    (!('kind' in value) || value.kind === 'reference') && 'phase' in value && typeof value.phase === 'string' &&
    (!('target' in value) || value.target === undefined || typeof value.target === 'string');
}

export function checkReferences(value: Value): Reference[] {
  const result: unknown = references(value);
  if (!Array.isArray(result) || !result.every(reference)) throw new TypeError('Invalid check reference.');
  return result;
}
