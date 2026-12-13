import type { Data } from './compose/yaml.ts';

export function isData(value: unknown): value is Data {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return true;
  if (typeof value !== 'object') return false;
  return Object.values(value).every(isData);
}
